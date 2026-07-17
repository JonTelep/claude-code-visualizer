// lib/tailer.js
//
// Polling tailer for a single Claude Code session: main transcript plus any
// subagent transcripts that appear mid-session. Deliberately polls instead
// of using fs.watch (unreliable across editors/platforms, and blind to
// files that don't exist yet, which subagent transcripts are until the
// agent spawns).

import { open, stat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseLine, SessionGraph } from './parser.js';

const POLL_INTERVAL_MS = 500;

/**
 * Read the byte range [offset, size) of a file as a raw Buffer. Callers
 * split on raw 0x0A and decode complete lines individually -- decoding this
 * chunk as a whole here would corrupt any multi-byte UTF-8 character split
 * across a poll boundary.
 * @param {string} filePath
 * @param {number} offset
 * @param {number} size
 * @returns {Promise<Buffer>}
 */
async function readAppended(filePath, offset, size) {
  const length = size - offset;
  if (length <= 0) return Buffer.alloc(0);
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, offset);
    return buffer;
  } finally {
    await handle.close();
  }
}

/**
 * Create a tailer that replays a session's transcript(s) from byte 0, then
 * polls for new bytes / new subagent files every 500ms.
 * @param {{projectsDir: string, slug: string, sessionId: string, onEvent: (event: object, offsets: {main: number, agents: Object<string, number>}) => void, initialOffsets?: {main: number, agents: Object<string, number>}|null}} opts
 * @returns {{start: () => void, stop: () => void}}
 */
export function createSessionTailer({ projectsDir, slug, sessionId, onEvent, initialOffsets = null }) {
  const graph = new SessionGraph(sessionId);
  const mainFilePath = path.join(projectsDir, slug, `${sessionId}.jsonl`);
  const subagentsDir = path.join(projectsDir, slug, sessionId, 'subagents');

  const initialMainOffset =
    initialOffsets && typeof initialOffsets.main === 'number' ? initialOffsets.main : 0;
  const mainState = { offset: initialMainOffset, carry: Buffer.alloc(0) };
  /** @type {Map<string, {offset: number, carry: Buffer}>} */
  const agentStates = new Map();

  // Seed agentStates for every agent named in the resume token *before* the
  // first scanForNewAgents() call. This does double duty: it gives each
  // agent its resume offset, and -- because scanForNewAgents skips any
  // agentId already in agentStates -- it prevents re-registering (and
  // re-emitting agent_spawn for) an agent the client already saw on a prior
  // connection. Agents not named in the token (including ones that spawn
  // after this resume point) still start fresh at offset 0.
  if (initialOffsets && initialOffsets.agents && typeof initialOffsets.agents === 'object') {
    for (const [agentId, offset] of Object.entries(initialOffsets.agents)) {
      if (typeof offset === 'number' && Number.isFinite(offset)) {
        agentStates.set(agentId, { offset, carry: Buffer.alloc(0) });
      }
    }
  }

  let timer = null;
  let stopped = false;

  /**
   * Bytes consumed into complete lines so far for a state: its offset minus
   * whatever trailing partial-line bytes are still held in carry.
   * @param {{offset: number, carry: Buffer}} state
   * @returns {number}
   */
  function settledOffset(state) {
    return state.offset - state.carry.length;
  }

  /**
   * Snapshot of consumed-through byte offsets across every file, as of one
   * emitted event: the emitting source uses its line-precise `overrideValue`
   * (the byte position just past that line's trailing `\n`); every other
   * file reports its current settled offset.
   * @param {'main'|'agent'|undefined} overrideKind
   * @param {string|undefined} overrideAgentId
   * @param {number|undefined} overrideValue
   */
  function snapshotOffsets(overrideKind, overrideAgentId, overrideValue) {
    const agents = {};
    for (const [agentId, state] of agentStates) {
      agents[agentId] =
        overrideKind === 'agent' && agentId === overrideAgentId ? overrideValue : settledOffset(state);
    }
    return {
      main: overrideKind === 'main' ? overrideValue : settledOffset(mainState),
      agents,
    };
  }

  /**
   * Tail one file (main or agent) from its current offset, feeding
   * complete lines through parseLine -> graph.applyEntry -> onEvent.
   * Never re-reads bytes already consumed; the trailing partial line is
   * held in `state.carry` (a Buffer) until a newline completes it. Splits
   * raw bytes on 0x0A before decoding so a multi-byte UTF-8 character split
   * across a poll boundary never corrupts a line.
   * @param {{offset: number, carry: Buffer}} state
   * @param {string} filePath
   * @param {{kind:'main'}|{kind:'agent', agentId: string}} source
   */
  async function tailOnce(state, filePath, source) {
    let size;
    try {
      const st = await stat(filePath);
      size = st.size;
    } catch {
      return; // doesn't exist (yet) or vanished; nothing to do this tick
    }

    if (size < state.offset) {
      // Unexpected truncation/rotation; not a scenario this phase handles,
      // but reset defensively rather than reading with a negative length.
      state.offset = 0;
      state.carry = Buffer.alloc(0);
    }
    if (size <= state.offset) return;

    const appended = await readAppended(filePath, state.offset, size);
    // Capture the pre-read offset and the *old* carry's byte length into
    // locals before either is reassigned below -- reading state.carry.length
    // after the reassignment would read the new (post-split) carry and
    // produce wrong per-line offsets.
    const preReadOffset = state.offset;
    const oldCarryLength = state.carry.length;
    state.offset = size;

    const combined = Buffer.concat([state.carry, appended]);
    const lines = [];
    let splitStart = 0;
    for (let i = 0; i < combined.length; i += 1) {
      if (combined[i] === 0x0a) {
        lines.push(combined.subarray(splitStart, i));
        splitStart = i + 1;
      }
    }
    state.carry = combined.subarray(splitStart); // trailing partial line (or empty)

    let runningStart = preReadOffset - oldCarryLength;
    for (const lineBuf of lines) {
      const lineOffset = runningStart + lineBuf.length + 1; // +1 for the consumed \n
      runningStart = lineOffset;

      const rawLine = lineBuf.toString('utf8');
      if (rawLine.trim() === '') continue;
      const entry = parseLine(rawLine);
      if (entry === null) continue;
      const events = graph.applyEntry(source, entry);
      for (const event of events) {
        const offsets = snapshotOffsets(
          source.kind,
          source.kind === 'agent' ? source.agentId : undefined,
          lineOffset
        );
        onEvent(event, offsets);
      }
    }
  }

  async function scanForNewAgents() {
    let files;
    try {
      files = await readdir(subagentsDir);
    } catch {
      return; // subagents/ doesn't exist yet; fine
    }

    for (const fileName of files) {
      if (!fileName.startsWith('agent-') || !fileName.endsWith('.meta.json')) continue;
      const agentId = fileName.slice('agent-'.length, fileName.length - '.meta.json'.length);
      if (agentStates.has(agentId)) continue;

      const metaPath = path.join(subagentsDir, fileName);
      let meta;
      try {
        const raw = await readFile(metaPath, 'utf8');
        meta = JSON.parse(raw);
      } catch {
        continue; // meta file not fully written yet; retry next tick
      }

      // Any agent named in the resume token was already seeded above (and
      // would have hit the `continue` on the line above); an agent reaching
      // this point is genuinely new to this connection, so it starts at 0.
      agentStates.set(agentId, { offset: 0, carry: Buffer.alloc(0) });
      const events = graph.registerAgent({
        agentId,
        agentType: meta.agentType,
        description: meta.description,
        toolUseId: meta.toolUseId,
      });
      for (const event of events) onEvent(event, snapshotOffsets());
    }
  }

  async function pollOnce() {
    await tailOnce(mainState, mainFilePath, { kind: 'main' });
    await scanForNewAgents();
    for (const [agentId, state] of agentStates) {
      const agentFilePath = path.join(subagentsDir, `agent-${agentId}.jsonl`);
      await tailOnce(state, agentFilePath, { kind: 'agent', agentId });
    }
  }

  function scheduleNext() {
    if (stopped) return;
    timer = setTimeout(tick, POLL_INTERVAL_MS);
  }

  async function tick() {
    if (stopped) return;
    try {
      await pollOnce();
    } catch {
      // A single bad poll must never kill the tailer.
    }
    scheduleNext();
  }

  function start() {
    // Fires immediately: with offsets starting at 0 this first tick *is*
    // the replay, via the exact same code path as every subsequent poll.
    tick();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return { start, stop };
}
