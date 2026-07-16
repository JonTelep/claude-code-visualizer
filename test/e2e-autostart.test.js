// test/e2e-autostart.test.js
//
// Discovery-foundation coverage for the autostart work: proves the health
// endpoint identifies the running process, and (from Prompt 2 on) exercises
// scripts/ensure-server.js — the idempotent launcher — as a real child
// process. This file deliberately breaks the repo's "tests never shell out"
// idiom: ensure-server's entire job is process management, so it must be
// driven as a subprocess to prove anything about lock files, spawn(), and
// exit codes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import { mkdtemp, rm, cp, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { startServer } from '../server.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');
const REPO_ROOT = path.join(__dirname, '..');
const ENSURE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ensure-server.js');

function get(port, requestPath) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      })
      .on('error', reject);
  });
}

test('e2e: GET /api/health identifies the running process', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-e2e-autostart-'));
  let handle;
  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });

    handle = await startServer({ port: 0, projectsDir: tmpDir });

    const res = await get(handle.port, '/api/health');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      app: 'visualize-claude-code',
      pid: process.pid,
    });
  } finally {
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// scripts/ensure-server.js coverage
// ---------------------------------------------------------------------------

/**
 * Build a hermetic env for one ensure-server invocation: a fresh state dir,
 * a copy of the sample-project fixture as CLAUDE_PROJECTS_DIR, and PORT=0 so
 * the OS assigns a free port (parallel test runs never collide).
 */
async function makeHermeticEnv() {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-ensure-state-'));
  const projectsDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-ensure-projects-'));
  await cp(FIXTURE_PROJECTS_DIR, projectsDir, { recursive: true });
  const stateFile = path.join(stateDir, 'state.json');
  return {
    stateDir,
    projectsDir,
    stateFile,
    env: {
      ...process.env,
      VISUALIZER_STATE_FILE: stateFile,
      CLAUDE_PROJECTS_DIR: projectsDir,
      PORT: '0',
    },
  };
}

async function cleanupHermeticEnv(ctx) {
  await rm(ctx.stateDir, { recursive: true, force: true });
  await rm(ctx.projectsDir, { recursive: true, force: true });
}

async function readStateFile(stateFile) {
  try {
    const raw = await readFile(stateFile, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Poll until process.kill(pid, 0) throws ESRCH — i.e. the pid is truly gone.
 */
async function waitForProcessExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return;
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`process ${pid} did not exit within ${timeoutMs}ms`);
}

/**
 * Kill a pid (if still alive) and wait for it to truly disappear. Safe to
 * call on an already-dead pid.
 */
async function killAndWait(pid, signal = 'SIGTERM') {
  if (!pid) return;
  try {
    process.kill(pid, signal);
  } catch (err) {
    if (err.code === 'ESRCH') return;
    throw err;
  }
  await waitForProcessExit(pid);
}

function runEnsure(env) {
  return execFileAsync(process.execPath, [ENSURE_SCRIPT], { env, cwd: os.tmpdir() });
}

test(
  'e2e: ensure-server is idempotent — repeated and concurrent runs yield one server and one URL',
  // FLAGSHIP TEST — must stay green forever (joins the two flagship tests in
  // README.md's "Test it" section). Proves the entire idempotency contract:
  // sequential re-runs don't respawn, and concurrent runs don't race into
  // two servers.
  async () => {
    // --- (a) + (b): first run, then a second sequential run -----------------
    const ctx1 = await makeHermeticEnv();
    let pid1;
    try {
      const first = await runEnsure(ctx1.env);
      assert.equal(first.stdout.trim().split('\n').length, 1, 'exactly one stdout line');
      assert.match(first.stdout.trim(), /^http:\/\/localhost:\d+$/);

      const state1 = await readStateFile(ctx1.stateFile);
      assert.ok(state1, 'state file written after first run');
      pid1 = state1.pid;

      const second = await runEnsure(ctx1.env);
      assert.match(second.stdout.trim(), /^http:\/\/localhost:\d+$/);
      assert.equal(second.stdout.trim(), first.stdout.trim(), 'second run prints the same URL');

      const state2 = await readStateFile(ctx1.stateFile);
      assert.equal(state2.pid, pid1, 'nothing respawned — pid unchanged');
    } finally {
      await killAndWait(pid1);
      await cleanupHermeticEnv(ctx1);
    }

    // --- (c): two concurrent runs from a second, clean state dir ------------
    const ctx2 = await makeHermeticEnv();
    let pid2;
    try {
      const before = await execFileAsync('pgrep', ['-f', 'server\\.js']).catch((err) => ({
        stdout: err.stdout || '',
      }));

      const [runA, runB] = await Promise.all([runEnsure(ctx2.env), runEnsure(ctx2.env)]);

      assert.match(runA.stdout.trim(), /^http:\/\/localhost:\d+$/);
      assert.match(runB.stdout.trim(), /^http:\/\/localhost:\d+$/);
      assert.equal(runA.stdout.trim(), runB.stdout.trim(), 'both concurrent runs print the same URL');

      const state = await readStateFile(ctx2.stateFile);
      assert.ok(state, 'state file names exactly one pid');
      pid2 = state.pid;

      // Kill the state-file pid, confirm it's truly gone, then diff process
      // snapshots — an orphaned second server would survive this kill and
      // show up in the "after" snapshot, proving the lock leaked a spawn.
      await killAndWait(pid2);

      const after = await execFileAsync('pgrep', ['-f', 'server\\.js']).catch((err) => ({
        stdout: err.stdout || '',
      }));

      assert.equal(after.stdout, before.stdout, 'no orphaned server survives — process snapshots identical');
      pid2 = null; // already killed and confirmed gone
    } finally {
      await killAndWait(pid2);
      await cleanupHermeticEnv(ctx2);
    }
  }
);

test('e2e: ensure-server falls through a stale state file pointing at a non-visualizer server', async () => {
  const ctx = await makeHermeticEnv();
  let stubServer;
  let pid;
  try {
    stubServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'some-other-dev-server', pid: 999999 }));
    });
    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: stubPort, pid: process.pid, startedAt: new Date().toISOString() })
    );

    const result = await runEnsure(ctx.env);
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);
    const printedPort = Number(result.stdout.trim().match(/:(\d+)$/)[1]);
    assert.notEqual(printedPort, stubPort, 'ignores the stale state file, spawns a real server instead');

    const state = await readStateFile(ctx.stateFile);
    assert.equal(state.port, printedPort);
    pid = state.pid;
  } finally {
    await killAndWait(pid);
    if (stubServer) await new Promise((resolve) => stubServer.close(resolve));
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: ensure-server falls through a state file pointing at a dead port', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    // Bind a server, note its port, close it — nothing listens there anymore.
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: deadPort, pid: process.pid, startedAt: new Date().toISOString() })
    );

    const result = await runEnsure(ctx.env);
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);

    const state = await readStateFile(ctx.stateFile);
    pid = state.pid;
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: ensure-server recovers from a stale lock file (no server running)', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    const lockPath = `${ctx.stateFile}.lock`;
    fs.writeFileSync(lockPath, '');
    const staleTime = (Date.now() - 60_000) / 1000;
    fs.utimesSync(lockPath, staleTime, staleTime);

    const result = await runEnsure(ctx.env);
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);

    const state = await readStateFile(ctx.stateFile);
    assert.ok(state);
    pid = state.pid;
    assert.ok(!fs.existsSync(lockPath), 'lock file cleaned up');
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: ensure-server recovers from a crashed spawner (lock aged 7s, past 10s by the time polling times out)', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    const lockPath = `${ctx.stateFile}.lock`;
    fs.writeFileSync(lockPath, '');
    const sevenSecondsAgo = (Date.now() - 7_000) / 1000;
    fs.utimesSync(lockPath, sevenSecondsAgo, sevenSecondsAgo);

    // This process does not hold the lock, so it polls for 5s (lock reaches
    // 12s old by then — past the 10s staleness threshold), re-checks
    // staleness, reclaims the lock, spawns, and succeeds. Budget generously
    // since this exercises the full 5s poll plus a fresh spawn+poll cycle.
    const result = await runEnsure(ctx.env);
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);

    const state = await readStateFile(ctx.stateFile);
    assert.ok(state);
    pid = state.pid;
    assert.ok(!fs.existsSync(lockPath), 'lock file cleaned up');
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});
