#!/usr/bin/env node
// scripts/ensure-server.js
//
// Idempotent launcher: guarantees "exactly one visualizer server is running"
// and prints its URL. Safe to run any number of times, concurrently, from any
// cwd. This is the command both the SessionStart hook and the `/visualize`
// skill invoke.
//
// Zero npm dependencies: only node:fs, node:path, node:url,
// node:child_process, and lib/state.js.
//
// Output contract: stdout carries exactly one line in every success path —
// `http://localhost:<actualPort>` — nothing else. Diagnostics go to stderr.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { stateFilePath, readState } from '../lib/state.js';
import { probeHealth } from '../lib/health.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, '..', 'server.js');

const POLL_INTERVAL_MS = 100;
const POLL_BUDGET_MS = 5000;
const STALE_LOCK_MS = 10000;
const KILL_POLL_INTERVAL_MS = 100;
const KILL_POLL_BUDGET_MS = 3000;

/**
 * Identity health-check: is the server at this port actually
 * visualize-claude-code, not some other process squatting the port?
 * Every failure mode (rejected fetch, abort timeout, non-200, non-JSON,
 * mismatched body) is equivalent to "not running" — never throws.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
async function isHealthy(port) {
  const body = await probeHealth(port);
  return body !== null && body.app === 'visualize-claude-code';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Is a healthy body's server running code older than what's on disk?
 * A missing sourceMtimeMs means a pre-Phase-4 server — always stale, which
 * is exactly the upgrade path this exists for.
 * @param {object} body
 * @returns {boolean}
 */
function isStale(body) {
  if (typeof body.sourceMtimeMs !== 'number') return true;
  return body.sourceMtimeMs < fs.statSync(SERVER_PATH).mtimeMs;
}

/**
 * Poll process.kill(pid, 0) until it throws ESRCH (pid truly gone) or the
 * budget is exhausted. Never escalates past SIGTERM — a wedged process is
 * left alone, never SIGKILLed.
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

/**
 * Try the current state file: if it names a healthy, fresh visualizer, we're
 * done. If it names a healthy but stale one (old code loaded), signal it to
 * exit and fall through to the normal lock/spawn/poll path — this is the
 * one place staleness is checked (step 1 only).
 * @returns {Promise<{port: number}|null>}
 */
async function checkExisting() {
  const state = readState();
  if (!state) return null;

  const body = await probeHealth(state.port);
  if (body === null || body.app !== 'visualize-claude-code') return null;

  if (!isStale(body)) return { port: state.port };

  process.stderr.write(`ensure-server: restarting stale server (pid ${state.pid})\n`);
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (err) {
    if (err.code !== 'ESRCH') throw err;
    // Already gone — fall through to spawn a fresh one.
    return null;
  }
  const died = await waitForDeath(state.pid);
  if (!died) {
    // Wedged: never SIGKILL, never fight it. Degrade to pre-staleness-check
    // behavior — report the old (still-running, still-healthy) server.
    return { port: state.port };
  }
  // It died: fall through so main() locks/spawns/polls a fresh server.
  return null;
}

/**
 * @param {string} lockPath
 * @returns {boolean} true if the lock's mtime is older than STALE_LOCK_MS
 */
function lockIsStale(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    return Date.now() - stat.mtimeMs > STALE_LOCK_MS;
  } catch {
    // Lock vanished between the caller noticing EEXIST and now — treat as
    // not stale (nothing to reap); caller will fall through to polling.
    return false;
  }
}

/**
 * Poll readState()+isHealthy() every 100ms up to a 5s budget. Used only for
 * the step-4 wait after we've just spawned (or are waiting on someone else's
 * spawn of) a server — never applies the staleness check, since a freshly
 * spawned server is never stale.
 * @returns {Promise<{port: number}|null>}
 */
async function pollForHealth() {
  const deadline = Date.now() + POLL_BUDGET_MS;
  while (Date.now() < deadline) {
    const state = readState();
    if (state && (await isHealthy(state.port))) return { port: state.port };
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

function spawnServer() {
  spawn(process.execPath, [SERVER_PATH], { detached: true, stdio: 'ignore' }).unref();
}

/**
 * Try to acquire the spawn lock. Returns 'acquired', 'skip' (someone else is
 * mid-spawn, poll instead), following the stale-lock-reap rules exactly.
 * @param {string} lockPath
 * @returns {number|null} fd if acquired, null if we should skip to polling
 */
function acquireLock(lockPath) {
  try {
    return fs.openSync(lockPath, 'wx');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (lockIsStale(lockPath)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // already gone; fall through to retry the open anyway.
      }
      try {
        return fs.openSync(lockPath, 'wx');
      } catch (retryErr) {
        if (retryErr.code !== 'EEXIST') throw retryErr;
        // Another stale-lock reaper won the race — treat exactly like a
        // fresh lock: someone else is mid-spawn.
        return null;
      }
    }
    // Fresh lock: someone else is mid-spawn.
    return null;
  }
}

async function main() {
  // Step 1: is a healthy server already known?
  const existing = await checkExisting();
  if (existing) {
    process.stdout.write(`http://localhost:${existing.port}\n`);
    return 0;
  }

  const lockPath = `${stateFilePath()}.lock`;

  // One full retry loop: normal path, plus the crashed-spawner recovery path
  // (poll timed out, lock is now stale, reclaim and retry once).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd = null;
    try {
      fd = acquireLock(lockPath);
    } catch (err) {
      process.stderr.write(`ensure-server: failed to acquire lock: ${err.message}\n`);
      return 1;
    }

    const heldLock = fd !== null;
    if (heldLock) {
      try {
        spawnServer();
      } finally {
        // Lock stays held until we observe success (or give up) below.
      }
    }

    const result = await pollForHealth();

    if (result) {
      if (heldLock) {
        try {
          fs.closeSync(fd);
          fs.unlinkSync(lockPath);
        } catch {
          // best-effort cleanup
        }
      }
      process.stdout.write(`http://localhost:${result.port}\n`);
      return 0;
    }

    // Timed out. If we don't hold the lock, re-check staleness once — a
    // spawner that died after acquiring the lock leaves a lock that has now
    // aged past 10s; if stale, retry the whole acquire+spawn+poll cycle.
    if (!heldLock) {
      if (attempt === 0 && lockIsStale(lockPath)) {
        continue; // one full retry
      }
      process.stderr.write('ensure-server: server did not become healthy within 5s\n');
      return 1;
    }

    // We held the lock and still timed out — give up, clean up our lock.
    try {
      fs.closeSync(fd);
      fs.unlinkSync(lockPath);
    } catch {
      // best-effort cleanup
    }
    process.stderr.write('ensure-server: server did not become healthy within 5s\n');
    return 1;
  }

  process.stderr.write('ensure-server: server did not become healthy within 5s\n');
  return 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`ensure-server: unexpected error: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  }
);
