#!/usr/bin/env node
// scripts/server-ctl.js
//
// Manual control surface for the visualizer server: `status` (is it running?
// where?) and `stop` (kill the recorded server safely, using the state file
// plus an identity check — never trust a bare pid).
//
// Zero npm dependencies: only node:fs, node:path, node:url, lib/state.js,
// lib/health.js.
//
// Deliberately does NOT implement `restart` (a manual restart is
// `make stop && make ensure`) and does NOT fold into ensure-server.js — that
// script's one-line-stdout contract is load-bearing for the SessionStart hook
// and the /visualize skill.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readState, stateFilePath } from '../lib/state.js';
import { probeHealth } from '../lib/health.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, '..', 'server.js');

const KILL_POLL_INTERVAL_MS = 100;
const KILL_POLL_BUDGET_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Delete the state file, but only if it still names the exact snapshot we
 * captured earlier (TOCTOU guard). A concurrent SessionStart hook may have
 * spawned a fresh server and written a new state file mid-stop; deleting
 * that new file would orphan a healthy server.
 * @param {{port: number, pid: number}} snapshot
 */
function guardedUnlink(snapshot) {
  const current = readState();
  if (!current) return;
  if (current.port === snapshot.port && current.pid === snapshot.pid) {
    try {
      fs.unlinkSync(stateFilePath());
    } catch {
      // already gone; nothing to do.
    }
  }
}

/**
 * Poll process.kill(pid, 0) until it throws ESRCH (pid truly gone) or the
 * budget is exhausted.
 * @param {number} pid
 * @returns {Promise<boolean>} true if the pid died within budget
 */
async function waitForDeath(pid) {
  const deadline = Date.now() + KILL_POLL_BUDGET_MS;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return true;
      throw err;
    }
    await sleep(KILL_POLL_INTERVAL_MS);
  }
  return false;
}

async function statusCmd() {
  const state = readState();
  if (!state) {
    process.stdout.write('not running\n');
    return 1;
  }

  const body = await probeHealth(state.port);
  if (body && body.app === 'visualize-claude-code') {
    const stale = typeof body.sourceMtimeMs !== 'number' || body.sourceMtimeMs < fs.statSync(SERVER_PATH).mtimeMs;
    const label = stale ? 'running (stale code)' : 'running';
    process.stdout.write(`${label}: http://localhost:${state.port} (pid ${state.pid})\n`);
    return 0;
  }

  process.stdout.write('not running (stale state file)\n');
  return 1;
}

async function stopCmd() {
  const state = readState();
  if (!state) {
    process.stdout.write('not running\n');
    return 0;
  }

  const snapshot = { port: state.port, pid: state.pid };

  let body = await probeHealth(snapshot.port);
  if (body === null) {
    // A 500ms timeout alone must not condemn a transiently slow but
    // legitimate server — retry the probe exactly once before concluding.
    body = await probeHealth(snapshot.port);
  }

  const identityMatches = body !== null && body.app === 'visualize-claude-code';

  if (identityMatches) {
    process.kill(snapshot.pid, 'SIGTERM');
    const died = await waitForDeath(snapshot.pid);
    if (!died) {
      process.stderr.write(
        `server-ctl: pid ${snapshot.pid} did not exit within ${KILL_POLL_BUDGET_MS}ms\n`
      );
      return 1;
    }
    guardedUnlink(snapshot);
    process.stdout.write(`stopped (pid ${snapshot.pid})\n`);
    return 0;
  }

  // Identity does not match (dead port, or another program on it) — never
  // send a signal, the recorded pid may have been reused by an unrelated
  // process.
  guardedUnlink(snapshot);
  process.stdout.write('not running (removed stale state file)\n');
  return 0;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'status') return statusCmd();
  if (cmd === 'stop') return stopCmd();
  process.stderr.write('usage: node scripts/server-ctl.js status|stop\n');
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`server-ctl: unexpected error: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  }
);
