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
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { startServer } from '../server.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');
const FIXTURE_SLUG = '-home-user-demo';
const FIXTURE_CWD = '/home/user/demo';
const FIXTURE_SESSION_ID = 'aaaa1111-2222-3333-4444-555566667777';
const REPO_ROOT = path.join(__dirname, '..');
const ENSURE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ensure-server.js');
const SERVER_CTL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'server-ctl.js');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'server.js');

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
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.app, 'visualize-claude-code');
    assert.equal(body.pid, process.pid);
    assert.equal(typeof body.startedAtMs, 'number');
    assert.equal(typeof body.sourceMtimeMs, 'number');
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

function runEnsure(env, args = []) {
  return execFileAsync(process.execPath, [ENSURE_SCRIPT, ...args], { env, cwd: os.tmpdir() });
}

/**
 * Poll until the state file exists and parses — i.e. the spawned server has
 * bootstrapped and written it.
 */
async function waitForStateFile(stateFile, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readStateFile(stateFile);
    if (state) return state;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`state file ${stateFile} did not appear within ${timeoutMs}ms`);
}

/**
 * Run scripts/server-ctl.js <subcommand> and normalize the result whether it
 * exits 0 or non-zero (execFile rejects on non-zero, but we want the exit
 * code and streams either way).
 */
async function runCtl(env, subcommand) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SERVER_CTL_SCRIPT, subcommand], {
      env,
      cwd: os.tmpdir(),
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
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

// ---------------------------------------------------------------------------
// Staleness detection (Phase 4 Prompt 3)
// ---------------------------------------------------------------------------

/**
 * Spawn a child process impersonating an old (or pre-Phase-4) visualizer
 * server: it serves /api/health on 127.0.0.1:0 with a fixed, ancient
 * sourceMtimeMs of 1 (older than any real file) — or, if `omitSourceMtimeMs`
 * is set, no sourceMtimeMs field at all, impersonating a pre-Phase-4 server.
 * It never touches the repo's real server.js mtime; it's just an inline
 * script standing in for "old code, still running."
 *
 * Readiness handshake: the child prints exactly one line (its OS-assigned
 * port) to stdout from the `listen` callback. The caller must read and parse
 * that line (bounded timeout, no retry loop) before trusting the port —
 * never race the listen callback.
 *
 * @param {{omitSourceMtimeMs?: boolean}} [opts]
 * @returns {Promise<{child: import('node:child_process').ChildProcess, port: number}>}
 */
function spawnImpostorServer({ omitSourceMtimeMs = false } = {}) {
  const bodyExpr = omitSourceMtimeMs
    ? "{ ok: true, app: 'visualize-claude-code', pid: process.pid, startedAtMs: 1 }"
    : "{ ok: true, app: 'visualize-claude-code', pid: process.pid, startedAtMs: 1, sourceMtimeMs: 1 }";
  const script = `
    const http = require('node:http');
    const body = JSON.stringify(${bodyExpr});
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      console.log(server.address().port);
    });
  `;

  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });

  const port = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('impostor server did not print its port within 5s'));
    }, 5000);
    let buf = '';
    function onData(chunk) {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve(Number(buf.slice(0, nl).trim()));
    }
    child.stdout.on('data', onData);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  return port.then((resolvedPort) => ({ child, port: resolvedPort }));
}

test('e2e: ensure-server restarts a healthy but stale server', async () => {
  const ctx = await makeHermeticEnv();
  let impostor;
  let newPid;
  try {
    impostor = await spawnImpostorServer();

    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: impostor.port, pid: impostor.child.pid, startedAt: new Date().toISOString() })
    );

    const result = await runEnsure(ctx.env);
    assert.equal(result.stdout.trim().split('\n').length, 1, 'exactly one stdout line');
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);
    const printedPort = Number(result.stdout.trim().match(/:(\d+)$/)[1]);
    assert.notEqual(printedPort, impostor.port, 'a fresh server was spawned on a new port');

    await waitForProcessExit(impostor.child.pid, 5000);

    const state = await readStateFile(ctx.stateFile);
    assert.ok(state);
    assert.notEqual(state.pid, impostor.child.pid, 'state file now names the new server');
    newPid = state.pid;
  } finally {
    await killAndWait(newPid);
    if (impostor) await killAndWait(impostor.child.pid).catch(() => {});
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: ensure-server treats a missing sourceMtimeMs (pre-Phase-4 server) as stale', async () => {
  const ctx = await makeHermeticEnv();
  let impostor;
  let newPid;
  try {
    impostor = await spawnImpostorServer({ omitSourceMtimeMs: true });

    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: impostor.port, pid: impostor.child.pid, startedAt: new Date().toISOString() })
    );

    const result = await runEnsure(ctx.env);
    assert.equal(result.stdout.trim().split('\n').length, 1, 'exactly one stdout line');
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);
    const printedPort = Number(result.stdout.trim().match(/:(\d+)$/)[1]);
    assert.notEqual(printedPort, impostor.port, 'a fresh server was spawned on a new port');

    await waitForProcessExit(impostor.child.pid, 5000);

    const state = await readStateFile(ctx.stateFile);
    assert.ok(state);
    assert.notEqual(state.pid, impostor.child.pid, 'state file now names the new server');
    newPid = state.pid;
  } finally {
    await killAndWait(newPid);
    if (impostor) await killAndWait(impostor.child.pid).catch(() => {});
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: server-ctl status reports stale code against an impostor old server', async () => {
  const ctx = await makeHermeticEnv();
  let impostor;
  try {
    impostor = await spawnImpostorServer();

    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: impostor.port, pid: impostor.child.pid, startedAt: new Date().toISOString() })
    );

    const result = await runCtl(ctx.env, 'status');
    assert.equal(result.code, 0);
    assert.match(result.stdout.trim(), /^running \(stale code\): http:\/\/localhost:\d+ \(pid \d+\)$/);
  } finally {
    if (impostor) await killAndWait(impostor.child.pid).catch(() => {});
    await cleanupHermeticEnv(ctx);
  }
});

// ---------------------------------------------------------------------------
// scripts/server-ctl.js coverage
// ---------------------------------------------------------------------------

test('e2e: server-ctl status with no state file reports not running', async () => {
  const ctx = await makeHermeticEnv();
  try {
    const result = await runCtl(ctx.env, 'status');
    assert.equal(result.code, 1);
    assert.equal(result.stdout.trim(), 'not running');
  } finally {
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: server-ctl status against a real running server reports its URL and pid', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    const ensured = await runEnsure(ctx.env);
    const ensuredUrl = ensured.stdout.trim();
    const state = await readStateFile(ctx.stateFile);
    pid = state.pid;

    const result = await runCtl(ctx.env, 'status');
    assert.equal(result.code, 0);
    assert.match(result.stdout.trim(), /^running: http:\/\/localhost:\d+ \(pid \d+\)$/);
    assert.equal(
      result.stdout.trim(),
      `running: ${ensuredUrl} (pid ${pid})`,
      'the URL matches the one ensure printed'
    );
    assert.ok(fs.existsSync(ctx.stateFile), 'state file still exists — status did not mutate');
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: server-ctl status with a state file pointing at a dead port reports stale, leaves file alone', async () => {
  const ctx = await makeHermeticEnv();
  try {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: deadPort, pid: process.pid, startedAt: new Date().toISOString() })
    );

    const result = await runCtl(ctx.env, 'status');
    assert.equal(result.code, 1);
    assert.equal(result.stdout.trim(), 'not running (stale state file)');
    assert.ok(fs.existsSync(ctx.stateFile), 'state file NOT deleted by status');
  } finally {
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: server-ctl stop against a running server stops it and removes the state file', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    await runEnsure(ctx.env);
    const state = await readStateFile(ctx.stateFile);
    pid = state.pid;

    const result = await runCtl(ctx.env, 'stop');
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), `stopped (pid ${pid})`);

    assert.throws(
      () => process.kill(pid, 0),
      (err) => err.code === 'ESRCH',
      'pid is gone'
    );
    assert.ok(!fs.existsSync(ctx.stateFile), 'state file removed');
    pid = null; // already confirmed dead
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: server-ctl stop is idempotent — stopping twice reports not running the second time', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    await runEnsure(ctx.env);
    const state = await readStateFile(ctx.stateFile);
    pid = state.pid;

    const first = await runCtl(ctx.env, 'stop');
    assert.equal(first.code, 0);
    pid = null; // confirmed stopped by the first call

    const second = await runCtl(ctx.env, 'stop');
    assert.equal(second.code, 0);
    assert.equal(second.stdout.trim(), 'not running');
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: server-ctl stop never signals a foreign process squatting the recorded pid', async () => {
  const ctx = await makeHermeticEnv();
  let stubServer;
  try {
    stubServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'some-other-app', pid: 999999 }));
    });
    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    // Point the state file's pid at THIS test process's own pid — if stop
    // ever sent a signal here, it would visibly kill (or hurt) the test
    // runner itself.
    fs.writeFileSync(
      ctx.stateFile,
      JSON.stringify({ port: stubPort, pid: process.pid, startedAt: new Date().toISOString() })
    );

    const result = await runCtl(ctx.env, 'stop');
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), 'not running (removed stale state file)');

    // Self-evidently still alive: kill(pid, 0) on our own pid never throws.
    assert.doesNotThrow(() => process.kill(process.pid, 0));

    // The stub must still answer — nothing was signaled.
    const res = await get(stubPort, '/api/health');
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).app, 'some-other-app');
  } finally {
    if (stubServer) await new Promise((resolve) => stubServer.close(resolve));
    await cleanupHermeticEnv(ctx);
  }
});

// ---------------------------------------------------------------------------
// Idle reaper coverage (server.js: idleExitMs / onIdleExit)
// ---------------------------------------------------------------------------

test(
  'e2e: an idle server reaps itself — exits on its own and removes its state file',
  // FLAGSHIP TEST — must stay green forever (joins the flagship list in
  // README.md's "Test it" section). Proves the core thesis of Phase 4
  // Prompt 2: a server with zero live sessions and zero connected SSE
  // clients shuts itself down after the idle window, cleaning up its state
  // file, with no signal sent from outside.
  async () => {
    const ctx = await makeHermeticEnv();
    // Override with an empty projects dir: no sessions at all, hence never
    // live. makeHermeticEnv's projectsDir is a copy of the fixture project,
    // which is fresh-mtime live:true for 30s — wrong for this test.
    const emptyProjectsDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-idle-empty-'));
    let child;
    try {
      child = spawn(process.execPath, [SERVER_SCRIPT], {
        env: { ...ctx.env, CLAUDE_PROJECTS_DIR: emptyProjectsDir, VISUALIZER_IDLE_MS: '1500' },
        stdio: 'ignore',
      });

      await waitForStateFile(ctx.stateFile);

      await waitForProcessExit(child.pid, 8000);
      child = null;

      assert.ok(!fs.existsSync(ctx.stateFile), 'state file removed after self-reap');
    } finally {
      if (child) child.kill('SIGKILL');
      await rm(emptyProjectsDir, { recursive: true, force: true });
      await cleanupHermeticEnv(ctx);
    }
  }
);

test('e2e: a connected client prevents reaping; the idle clock starts once it disconnects', async () => {
  const ctx = await makeHermeticEnv();
  // No sessions at all — an empty projects dir, so listSessions never reports live.
  const emptyProjectsDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-idle-empty-'));
  let child;
  let clientReq;
  try {
    child = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...ctx.env,
        CLAUDE_PROJECTS_DIR: emptyProjectsDir,
        VISUALIZER_IDLE_MS: '1500',
      },
      stdio: 'ignore',
    });

    const bootState = await waitForStateFile(ctx.stateFile);

    clientReq = http.get({ host: '127.0.0.1', port: bootState.port, path: '/api/overview' });
    // Drain the response so the socket doesn't back up; we only care about
    // keeping the connection open.
    await new Promise((resolve) => clientReq.on('response', (res) => { res.on('data', () => {}); resolve(); }));

    await new Promise((resolve) => setTimeout(resolve, 2500));

    assert.doesNotThrow(() => process.kill(child.pid, 0), 'server still alive with a connected SSE client');

    clientReq.destroy();

    await waitForProcessExit(child.pid, 8000);
    child = null;
  } finally {
    if (clientReq) clientReq.destroy();
    if (child) child.kill('SIGKILL');
    await rm(emptyProjectsDir, { recursive: true, force: true });
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: a live session prevents reaping', async () => {
  // ctx.projectsDir already holds a fresh copy of the fixture project (see
  // makeHermeticEnv) — copying resets mtimes to now, so it reads live:true
  // for the next 30s (the established gotcha).
  const ctx = await makeHermeticEnv();
  let child;
  try {
    child = spawn(process.execPath, [SERVER_SCRIPT], {
      env: { ...ctx.env, VISUALIZER_IDLE_MS: '1500' },
      stdio: 'ignore',
    });

    await waitForStateFile(ctx.stateFile);

    await new Promise((resolve) => setTimeout(resolve, 3000));

    assert.doesNotThrow(() => process.kill(child.pid, 0), 'server still alive — a live session blocks reaping');

    // Can't wait out the 30s live window here; the positive reap path is
    // already proven by the flagship test above. This test only proves
    // live-blocks-reap, so we stop it explicitly.
    child.kill('SIGTERM');
    await waitForProcessExit(child.pid, 8000);
    child = null;
  } finally {
    if (child) child.kill('SIGKILL');
    await cleanupHermeticEnv(ctx);
  }
});

// ---------------------------------------------------------------------------
// --cwd deep-link coverage (Prompt 7)
// ---------------------------------------------------------------------------

test('e2e: ensure-server --cwd prints a deep link to the matching session (spawn path)', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    const result = await runEnsure(ctx.env, ['--cwd', FIXTURE_CWD]);
    assert.equal(result.stdout.trim().split('\n').length, 1, 'exactly one stdout line');
    assert.match(
      result.stdout.trim(),
      new RegExp(`^http://localhost:\\d+/#/s/${FIXTURE_SLUG}/${FIXTURE_SESSION_ID}$`)
    );

    const state = await readStateFile(ctx.stateFile);
    assert.ok(state, 'state file written');
    pid = state.pid;
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: ensure-server --cwd prints a deep link against an already-healthy server (fast path)', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    const first = await runEnsure(ctx.env);
    assert.match(first.stdout.trim(), /^http:\/\/localhost:\d+$/);

    const state1 = await readStateFile(ctx.stateFile);
    assert.ok(state1, 'state file written after first run');
    pid = state1.pid;

    const second = await runEnsure(ctx.env, ['--cwd', FIXTURE_CWD]);
    assert.match(
      second.stdout.trim(),
      new RegExp(`^http://localhost:\\d+/#/s/${FIXTURE_SLUG}/${FIXTURE_SESSION_ID}$`)
    );

    const state2 = await readStateFile(ctx.stateFile);
    assert.equal(state2.pid, pid, 'nothing respawned — pid unchanged');
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});

test('e2e: ensure-server --cwd with no matching project prints the plain URL', async () => {
  const ctx = await makeHermeticEnv();
  let pid;
  try {
    const result = await runEnsure(ctx.env, ['--cwd', '/no/such/project']);
    assert.equal(result.stdout.trim().split('\n').length, 1, 'exactly one stdout line');
    assert.match(result.stdout.trim(), /^http:\/\/localhost:\d+$/);

    const state = await readStateFile(ctx.stateFile);
    assert.ok(state, 'state file written');
    pid = state.pid;
  } finally {
    await killAndWait(pid);
    await cleanupHermeticEnv(ctx);
  }
});
