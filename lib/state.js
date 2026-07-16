// lib/state.js
//
// The single owner of state-file knowledge: where it lives, how to write it
// atomically, and how to read it back without ever throwing. No other
// module may hardcode the state file path.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Resolve the state file path. Read at call time (not module load time) so
 * tests can point this at a tmp path per-test via VISUALIZER_STATE_FILE,
 * the same pattern as CLAUDE_PROJECTS_DIR in startServer (server.js:265).
 * @returns {string}
 */
export function stateFilePath() {
  return process.env.VISUALIZER_STATE_FILE || path.join(os.homedir(), '.claude', 'visualize-claude-code.state.json');
}

/**
 * Write {port, pid, startedAt} to the state file atomically: write to a
 * `.tmp` sibling then rename over the real path, so a concurrent reader
 * never observes a half-written file.
 * @param {{port: number, pid: number}} args
 */
export function writeState({ port, pid }) {
  const filePath = stateFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify({ port, pid, startedAt: new Date().toISOString() }, null, 2);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, payload);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Read and validate the state file. Never throws: a missing file, unreadable
 * file, malformed JSON, or non-numeric port/pid all resolve to null.
 * @returns {{port: number, pid: number, startedAt: string}|null}
 */
export function readState() {
  let raw;
  try {
    raw = fs.readFileSync(stateFilePath(), 'utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const { port, pid, startedAt } = parsed;
  if (typeof port !== 'number' || typeof pid !== 'number') return null;
  return { port, pid, startedAt };
}
