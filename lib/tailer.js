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
 * Read the byte range [offset, size) of a file as utf8 text.
 * @param {string} filePath
 * @param {number} offset
 * @param {number} size
 * @returns {Promise<string>}
 */
async function readAppended(filePath, offset, size) {
  const length = size - offset;
  if (length <= 0) return '';
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, offset);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Create a tailer that replays a session's transcript(s) from byte 0, then
 * polls for new bytes / new subagent files every 500ms.
 * @param {{projectsDir: string, slug: string, sessionId: string, onEvent: (event: object) => void}} opts
 * @returns {{start: () => void, stop: () => void}}
 */
export function createSessionTailer({ projectsDir, slug, sessionId, onEvent }) {
  const graph = new SessionGraph(sessionId);
  const mainFilePath = path.join(projectsDir, slug, `${sessionId}.jsonl`);
  const subagentsDir = path.join(projectsDir, slug, sessionId, 'subagents');

  const mainState = { offset: 0, carry: '' };
  /** @type {Map<string, {offset: number, carry: string}>} */
  const agentStates = new Map();

  let timer = null;
  let stopped = false;

  /**
   * Tail one file (main or agent) from its current offset, feeding
   * complete lines through parseLine -> graph.applyEntry -> onEvent.
   * Never re-reads bytes already consumed; the trailing partial line is
   * held in `state.carry` until a newline completes it.
   * @param {{offset: number, carry: string}} state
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
      state.carry = '';
    }
    if (size <= state.offset) return;

    const appended = await readAppended(filePath, state.offset, size);
    state.offset = size;

    const combined = state.carry + appended;
    const lines = combined.split('\n');
    state.carry = lines.pop(); // trailing partial line (or '' if combined ended in \n)

    for (const rawLine of lines) {
      if (rawLine.trim() === '') continue;
      const entry = parseLine(rawLine);
      if (entry === null) continue;
      const events = graph.applyEntry(source, entry);
      for (const event of events) onEvent(event);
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

      agentStates.set(agentId, { offset: 0, carry: '' });
      const events = graph.registerAgent({
        agentId,
        agentType: meta.agentType,
        description: meta.description,
        toolUseId: meta.toolUseId,
      });
      for (const event of events) onEvent(event);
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
