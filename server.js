// server.js
//
// Zero-dependency HTTP server: session index, live SSE replay+tail, and
// static file serving for the (currently placeholder) frontend.

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fsp, unlinkSync, statSync } from 'node:fs';

import { listSessions } from './lib/sessions.js';
import { listSkills } from './lib/skills.js';
import { createSessionTailer } from './lib/tailer.js';
import { createOverviewAggregator } from './lib/overview.js';
import { writeState, stateFilePath } from './lib/state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_ROOT_WITH_SEP = path.resolve(PUBLIC_DIR) + path.sep;

// Captured once at module load: lets /api/health report when this process's
// source was last modified on disk, so ensure-server can detect "server is
// running, but on old code" after a git pull.
const SOURCE_MTIME_MS = (() => {
  try {
    return statSync(fileURLToPath(import.meta.url)).mtimeMs;
  } catch {
    return 0;
  }
})();
const STARTED_AT_MS = Date.now();

const SAFE_PARAM = /^[A-Za-z0-9._-]+$/;
const KEEPALIVE_MS = 15000;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function isSafeParam(value) {
  return typeof value === 'string' && value.length > 0 && SAFE_PARAM.test(value) && !value.includes('..');
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Resolve a request pathname to an absolute path inside PUBLIC_DIR, or null
 * if it would escape (path traversal). Resolves first, then checks
 * containment -- never trusts the raw string.
 * @param {string} pathname
 * @returns {string|null}
 */
function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, relative);
  if (resolved !== path.resolve(PUBLIC_DIR) && !resolved.startsWith(PUBLIC_ROOT_WITH_SEP)) {
    return null;
  }
  return resolved;
}

async function serveStatic(req, res, pathname) {
  const resolved = resolveStaticPath(pathname);
  if (resolved === null) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  let data;
  try {
    const st = await fsp.stat(resolved);
    if (!st.isFile()) throw new Error('not a file');
    data = await fsp.readFile(resolved);
  } catch {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const ext = path.extname(resolved);
  const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': data.length });
  res.end(data);
}

async function handleSessions(req, res, projectsDir) {
  try {
    const sessions = await listSessions(projectsDir);
    sendJson(res, 200, sessions);
  } catch (err) {
    sendJson(res, 500, { error: 'failed to list sessions', message: String(err && err.message) });
  }
}

async function handleSkills(req, res, skillsDir) {
  // listSkills never throws: a missing skills dir is just an empty list.
  sendJson(res, 200, await listSkills(skillsDir));
}

/**
 * Decode a `Last-Event-ID` header value into a tailer `initialOffsets`
 * object, or null if it is missing/malformed in any way. Never throws: an
 * unparseable resume token just means a full replay from 0, not an error.
 * @param {string|string[]|undefined} headerValue
 * @returns {{main: number, agents: Object<string, number>}|null}
 */
function parseResumeToken(headerValue) {
  if (typeof headerValue !== 'string' || headerValue.length === 0) return null;
  try {
    const decoded = Buffer.from(headerValue, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (typeof parsed !== 'object' || parsed === null) return null;
    if (typeof parsed.main !== 'number' || !Number.isFinite(parsed.main)) return null;
    if (typeof parsed.agents !== 'object' || parsed.agents === null || Array.isArray(parsed.agents)) return null;
    for (const value of Object.values(parsed.agents)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    }
    return { main: parsed.main, agents: parsed.agents };
  } catch {
    return null;
  }
}

function handleStream(req, res, projectsDir, url, onStreamOpen, onStreamClose) {
  const slug = url.searchParams.get('slug');
  const sessionId = url.searchParams.get('session');

  if (!isSafeParam(slug) || !isSafeParam(sessionId)) {
    sendJson(res, 404, { error: 'invalid session reference' });
    return;
  }

  const initialOffsets = parseResumeToken(req.headers['last-event-id']);

  const mainFilePath = path.join(projectsDir, slug, `${sessionId}.jsonl`);

  // Attach the disconnect guard before the async stat, not after: if the
  // client disconnects during the stat gap, 'close' has already fired by
  // the time openStream() would otherwise register its listeners, and
  // cleanup() would never run (leaking the tailer's polls and timers).
  let closedBeforeOpen = false;
  function markClosedBeforeOpen() {
    closedBeforeOpen = true;
  }
  req.on('close', markClosedBeforeOpen);
  res.on('close', markClosedBeforeOpen);

  fsp
    .stat(mainFilePath)
    .then((st) => {
      if (!st.isFile()) throw new Error('not a file');
      openStream();
    })
    .catch(() => {
      if (closedBeforeOpen) return;
      sendJson(res, 404, { error: 'session not found' });
    });

  function openStream() {
    req.off('close', markClosedBeforeOpen);
    res.off('close', markClosedBeforeOpen);

    if (closedBeforeOpen || req.destroyed || res.destroyed || res.writableEnded) {
      return;
    }

    onStreamOpen();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();

    const tailer = createSessionTailer({
      projectsDir,
      slug,
      sessionId,
      initialOffsets,
      onEvent(event, offsets) {
        const id = Buffer.from(JSON.stringify(offsets)).toString('base64url');
        res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
      },
    });

    const keepaliveTimer = setInterval(() => {
      res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);

    let cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepaliveTimer);
      tailer.stop();
      onStreamClose();
    }

    req.on('close', cleanup);
    res.on('close', cleanup);

    tailer.start();
  }
}

function handleOverview(req, res, projectsDir, onStreamOpen, onStreamClose) {
  onStreamOpen();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  const aggregator = createOverviewAggregator({
    projectsDir,
    onEvent(event) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    },
  });

  const keepaliveTimer = setInterval(() => {
    res.write(': keepalive\n\n');
  }, KEEPALIVE_MS);

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(keepaliveTimer);
    aggregator.stop();
    onStreamClose();
  }

  req.on('close', cleanup);
  res.on('close', cleanup);

  aggregator.start();
}

function requestListener(projectsDir, skillsDir, getActiveStreams, incStreams, decStreams) {
  return (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 404, { error: 'bad request' });
      return;
    }

    const { pathname } = url;

    if (pathname === '/api/sessions') {
      handleSessions(req, res, projectsDir);
      return;
    }

    if (pathname === '/api/skills') {
      handleSkills(req, res, skillsDir);
      return;
    }

    if (pathname === '/api/stream') {
      handleStream(req, res, projectsDir, url, incStreams, decStreams);
      return;
    }

    if (pathname === '/api/overview') {
      handleOverview(req, res, projectsDir, incStreams, decStreams);
      return;
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        app: 'visualize-claude-code',
        pid: process.pid,
        startedAtMs: STARTED_AT_MS,
        sourceMtimeMs: SOURCE_MTIME_MS,
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    serveStatic(req, res, pathname);
  };
}

/**
 * Start the visualizer server.
 * @param {{port?: number, projectsDir?: string, skillsDir?: string, idleExitMs?: number, onIdleExit?: (() => void)|null}} opts
 * @returns {Promise<{server: import('node:http').Server, port: number, activeStreams: () => number}>}
 */
export function startServer({
  port = Number(process.env.PORT ?? 3000),
  projectsDir = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'),
  skillsDir = process.env.CLAUDE_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills'),
  idleExitMs = 0,
  onIdleExit = null,
} = {}) {
  return new Promise((resolve, reject) => {
    let activeStreamCount = 0;
    const incStreams = () => {
      activeStreamCount += 1;
    };
    const decStreams = () => {
      activeStreamCount -= 1;
    };

    const server = http.createServer(
      requestListener(projectsDir, skillsDir, () => activeStreamCount, incStreams, decStreams)
    );

    const maxPort = port + 100;
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < maxPort) {
        port += 1;
        server.listen(port, '127.0.0.1');
      } else {
        reject(err);
      }
    });

    let idleTimer = null;
    if (idleExitMs > 0) {
      let idleSinceMs = null;
      const checkMs = Math.max(250, Math.min(60_000, Math.floor(idleExitMs / 4)));

      idleTimer = setInterval(async () => {
        try {
          if (activeStreamCount !== 0) {
            idleSinceMs = null;
            return;
          }
          const sessions = await listSessions(projectsDir);
          // Re-check the live counter synchronously right after the async
          // scan resolves: a client may have connected while we awaited.
          if (activeStreamCount !== 0) {
            idleSinceMs = null;
            return;
          }
          const anyLive = sessions.some((s) => s.live === true);
          if (anyLive) {
            idleSinceMs = null;
            return;
          }
          if (idleSinceMs === null) {
            idleSinceMs = Date.now();
            return;
          }
          if (Date.now() - idleSinceMs >= idleExitMs) {
            clearInterval(idleTimer);
            server.close();
            if (typeof onIdleExit === 'function') onIdleExit();
          }
        } catch {
          // A failed check counts as non-idle: never reap on an error.
          idleSinceMs = null;
        }
      }, checkMs);
    }

    server.on('close', () => {
      if (idleTimer) clearInterval(idleTimer);
    });

    server.listen(port, '127.0.0.1', () => {
      const actualPort = server.address().port;
      resolve({ server, port: actualPort, activeStreams: () => activeStreamCount });
    });
  });
}

function cleanupStateAndExit() {
  try {
    unlinkSync(stateFilePath());
  } catch {
    // best-effort: nothing to clean up, or already gone.
  }
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startServer({
    idleExitMs: Number(process.env.VISUALIZER_IDLE_MS ?? 30 * 60_000),
    onIdleExit: cleanupStateAndExit,
  }).then(({ port }) => {
    writeState({ port, pid: process.pid });
    console.log(`listening on http://localhost:${port}`);
  });

  process.on('SIGINT', cleanupStateAndExit);
  process.on('SIGTERM', cleanupStateAndExit);
}
