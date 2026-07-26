import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp, rm, appendFile, writeFile, mkdir, cp, stat } from 'node:fs/promises';

import { startServer } from '../server.js';
import { createSessionTailer } from '../lib/tailer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');

const SLUG = '-home-user-demo';
const SESSION_ID = 'aaaa1111-2222-3333-4444-555566667777';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await sleep(intervalMs);
  }
}

function userLine(uuid, text, ts) {
  return (
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'user',
      message: { role: 'user', content: text },
      uuid,
      timestamp: ts,
      sessionId: 'resume-test-session',
      cwd: '/home/user/demo',
      version: '2.1.180',
    }) + '\n'
  );
}

function assistantTextLine(uuid, text, ts) {
  return (
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      uuid,
      timestamp: ts,
      sessionId: 'resume-test-session',
      cwd: '/home/user/demo',
      version: '2.1.180',
    }) + '\n'
  );
}

// --- Tailer unit-level tests --------------------------------------------

test('tailer: a single write of three lines yields three onEvent calls with strictly increasing offsets.main, last equal to file size', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-resume-unit-'));
  try {
    const slug = 'proj';
    const sessionId = 'sess1';
    const sessionDir = path.join(tmpDir, slug);
    await mkdir(sessionDir, { recursive: true });
    const mainFilePath = path.join(sessionDir, `${sessionId}.jsonl`);

    const line1 = userLine('u1', 'one', '2026-07-01T10:00:00.000Z');
    const line2 = userLine('u2', 'two', '2026-07-01T10:00:01.000Z');
    const line3 = userLine('u3', 'three', '2026-07-01T10:00:02.000Z');
    await writeFile(mainFilePath, line1 + line2 + line3);

    const seen = [];
    const tailer = createSessionTailer({
      projectsDir: tmpDir,
      slug,
      sessionId,
      onEvent(event, offsets) {
        seen.push({ event, offsets });
      },
    });

    tailer.start();
    const gotAll = await waitFor(() => seen.length >= 3, 2000);
    tailer.stop();

    assert.ok(gotAll, `expected 3 events, got ${seen.length}`);
    assert.equal(seen.length, 3, 'expected exactly three onEvent calls');

    const offsets = seen.map((s) => s.offsets.main);
    assert.ok(offsets[0] < offsets[1], 'offsets must strictly increase (1 -> 2)');
    assert.ok(offsets[1] < offsets[2], 'offsets must strictly increase (2 -> 3)');

    const st = await stat(mainFilePath);
    assert.equal(offsets[2], st.size, 'last offset must equal the file byte size');

    // Resume from the offset after line 2: expect exactly the third event.
    const resumeSeen = [];
    const resumeTailer = createSessionTailer({
      projectsDir: tmpDir,
      slug,
      sessionId,
      initialOffsets: { main: offsets[1], agents: {} },
      onEvent(event, off) {
        resumeSeen.push({ event, offsets: off });
      },
    });
    resumeTailer.start();
    const gotResume = await waitFor(() => resumeSeen.length >= 1, 2000);
    await sleep(600); // give a second poll tick a chance to (wrongly) re-emit
    resumeTailer.stop();

    assert.ok(gotResume, 'resumed tailer produced no events');
    assert.equal(resumeSeen.length, 1, 'resumed tailer must yield exactly the third event');
    assert.equal(resumeSeen[0].event.uuid, 'u3', 'resumed event must be the third line');
    assert.equal(resumeSeen[0].offsets.main, offsets[2], 'resumed event offset must match the original');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('tailer: carry-boundary offsets are byte-exact across an incomplete-line poll boundary', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-resume-carry-'));
  try {
    const slug = 'proj';
    const sessionId = 'sess1';
    const sessionDir = path.join(tmpDir, slug);
    await mkdir(sessionDir, { recursive: true });
    const mainFilePath = path.join(sessionDir, `${sessionId}.jsonl`);

    const line1 = userLine('u1', 'one', '2026-07-01T10:00:00.000Z');
    const fullLine2 = userLine('u2', 'two', '2026-07-01T10:00:01.000Z');
    // Split line2 mid-way to leave a non-empty carry after the first poll.
    const splitPoint = Math.floor(fullLine2.length / 2);
    const line2PartA = fullLine2.slice(0, splitPoint);
    const line2PartB = fullLine2.slice(splitPoint);
    const line3 = userLine('u3', 'three', '2026-07-01T10:00:02.000Z');
    const line4 = userLine('u4', 'four', '2026-07-01T10:00:03.000Z');

    await writeFile(mainFilePath, line1 + line2PartA);

    const seen = [];
    const tailer = createSessionTailer({
      projectsDir: tmpDir,
      slug,
      sessionId,
      onEvent(event, offsets) {
        seen.push({ event, offsets });
      },
    });
    tailer.start();

    const gotFirst = await waitFor(() => seen.length >= 1, 2000);
    assert.ok(gotFirst, 'expected the first (complete) line to be emitted');
    assert.equal(seen.length, 1, 'the incomplete second line must not be emitted yet');
    assert.equal(seen[0].offsets.main, line1.length, 'first offset must equal byte length of line 1');

    // Append the remainder of line2 plus two further complete lines.
    await appendFile(mainFilePath, line2PartB + line3 + line4);

    const gotRest = await waitFor(() => seen.length >= 4, 2000);
    tailer.stop();

    assert.ok(gotRest, `expected 4 total events, got ${seen.length}`);
    assert.equal(seen.length, 4);

    const expectedOffsets = [
      line1.length,
      line1.length + fullLine2.length,
      line1.length + fullLine2.length + line3.length,
      line1.length + fullLine2.length + line3.length + line4.length,
    ];
    assert.deepEqual(
      seen.map((s) => s.offsets.main),
      expectedOffsets,
      'every reported offset must equal its hand-computed byte position'
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('tailer: multi-byte UTF-8 split mid-character across two polls decodes cleanly with correct offsets', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-resume-utf8-'));
  try {
    const slug = 'proj';
    const sessionId = 'sess1';
    const sessionDir = path.join(tmpDir, slug);
    await mkdir(sessionDir, { recursive: true });
    const mainFilePath = path.join(sessionDir, `${sessionId}.jsonl`);

    const text = '日本語 héllo';
    const line = assistantTextLine('u1', text, '2026-07-01T10:00:00.000Z');
    const lineBuf = Buffer.from(line, 'utf8');

    // Split mid-character: find a byte offset that lands inside a
    // multi-byte sequence (not on a UTF-8 lead-byte boundary).
    let splitAt = -1;
    for (let i = 1; i < lineBuf.length; i += 1) {
      // A continuation byte has the top two bits `10`.
      if ((lineBuf[i] & 0xc0) === 0x80) {
        splitAt = i;
        break;
      }
    }
    assert.ok(splitAt > 0, 'test setup: expected a multi-byte character in the fixture line');

    const partA = lineBuf.subarray(0, splitAt);
    const partB = lineBuf.subarray(splitAt);

    await writeFile(mainFilePath, partA);

    const seen = [];
    const tailer = createSessionTailer({
      projectsDir: tmpDir,
      slug,
      sessionId,
      onEvent(event, offsets) {
        seen.push({ event, offsets });
      },
    });
    tailer.start();

    // Give the first (partial-line) poll a moment; nothing should emit yet.
    await sleep(600);
    assert.equal(seen.length, 0, 'a mid-character partial line must not be emitted');

    await appendFile(mainFilePath, partB);

    const gotEvent = await waitFor(() => seen.length >= 1, 2000);
    tailer.stop();

    assert.ok(gotEvent, 'expected the completed multi-byte line to be emitted');
    assert.equal(seen.length, 1);
    assert.ok(!seen[0].event.text.includes('�'), 'emitted text must contain no U+FFFD replacement chars');
    assert.equal(seen[0].event.text, text, 'emitted text must match the original multi-byte text exactly');
    assert.equal(seen[0].offsets.main, lineBuf.length, 'offset must equal the hand-computed byte position');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// --- HTTP e2e: resume via Last-Event-ID ---------------------------------

/**
 * Open an SSE connection with plain http.get, incrementally parsing
 * `id: <token>\ndata: <json>\n\n` frames into `events`/`ids` as they arrive.
 * @returns {{req: import('node:http').ClientRequest, events: Array<object>, ids: Array<string>, ready: Promise<{statusCode:number}>}}
 */
function openSseStream(port, slug, sessionId, extraHeaders) {
  const events = [];
  const ids = [];
  let buffer = '';
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const req = http.get(
    {
      host: '127.0.0.1',
      port,
      path: `/api/stream?slug=${encodeURIComponent(slug)}&session=${encodeURIComponent(sessionId)}`,
      headers: extraHeaders || {},
    },
    (res) => {
      resolveReady({ statusCode: res.statusCode });
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let sepIndex;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          let frameId = null;
          for (const line of frame.split('\n')) {
            if (line.startsWith('id: ')) {
              frameId = line.slice('id: '.length);
            } else if (line.startsWith('data: ')) {
              try {
                events.push(JSON.parse(line.slice('data: '.length)));
                ids.push(frameId);
              } catch {
                // ignore malformed frame
              }
            }
          }
        }
      });
    }
  );
  req.on('error', () => {
    // Connection reset on close is expected; nothing to do.
  });

  return { req, events, ids, ready };
}

test('e2e: id: lines are present on every event, and a fresh connect (no Last-Event-ID) yields the full replay', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-resume-e2e-fresh-'));
  let handle;
  let stream;
  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });
    handle = await startServer({ port: 0, projectsDir: tmpDir });

    stream = openSseStream(handle.port, SLUG, SESSION_ID);
    const { statusCode } = await stream.ready;
    assert.equal(statusCode, 200);

    const replayLanded = await waitFor(
      () => stream.events.some((e) => e.type === 'agent_spawn' && e.agentId === 'deadbeef01'),
      5000
    );
    assert.ok(replayLanded, 'replay did not land in time');
    await sleep(50);

    assert.ok(stream.events.length > 0, 'expected replay events');
    assert.ok(
      stream.ids.every((id) => typeof id === 'string' && id.length > 0),
      'every event must carry a non-empty id:'
    );

    stream.req.destroy();
    await waitFor(() => handle.activeStreams() === 0, 1000);
  } finally {
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('e2e: reconnect with Last-Event-ID resumes exactly at appended lines, with no duplicate replay', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-resume-e2e-'));
  let handle;
  let stream1;
  let stream2;
  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });
    handle = await startServer({ port: 0, projectsDir: tmpDir });

    stream1 = openSseStream(handle.port, SLUG, SESSION_ID);
    const ready1 = await stream1.ready;
    assert.equal(ready1.statusCode, 200);

    const replayLanded = await waitFor(
      () =>
        stream1.events.some(
          (e) => e.type === 'tool_end' && e.toolUseId === 'toolu_agent_grep_1'
        ),
      5000
    );
    assert.ok(replayLanded, 'replay did not fully land in time (fixture ends with the agent Grep tool_end)');
    await sleep(200);

    const originalEventCount = stream1.events.length;
    const originalUuids = new Set(
      stream1.events.filter((e) => e.uuid).map((e) => e.uuid)
    );
    const lastId = stream1.ids[stream1.ids.length - 1];
    assert.ok(lastId, 'expected a captured id: from the first connection');

    // Disconnect after replay settles.
    stream1.req.destroy();
    await waitFor(() => handle.activeStreams() === 0, 1000);

    // Append two new transcript lines.
    const mainFilePath = path.join(tmpDir, SLUG, `${SESSION_ID}.jsonl`);
    const newLine1 = userLine('resume-u1', 'resumed prompt one', '2026-07-01T10:01:00.000Z');
    const newLine2 = userLine('resume-u2', 'resumed prompt two', '2026-07-01T10:01:01.000Z');
    await appendFile(mainFilePath, newLine1 + newLine2);

    // Reconnect with Last-Event-ID.
    stream2 = openSseStream(handle.port, SLUG, SESSION_ID, { 'Last-Event-ID': lastId });
    const ready2 = await stream2.ready;
    assert.equal(ready2.statusCode, 200);

    const gotBoth = await waitFor(
      () =>
        stream2.events.some((e) => e.uuid === 'resume-u1') &&
        stream2.events.some((e) => e.uuid === 'resume-u2'),
      2000
    );
    await sleep(600); // let a couple more poll ticks pass to rule out extra replay

    assert.ok(gotBoth, 'expected both new events to arrive on the resumed connection');
    assert.equal(stream2.events.length, 2, 'expected exactly the two new events, nothing replayed');

    for (const e of stream2.events) {
      if (e.uuid) assert.ok(!originalUuids.has(e.uuid), `unexpected duplicate of an old uuid: ${e.uuid}`);
    }

    assert.equal(originalEventCount > 0, true);

    stream2.req.destroy();
    await waitFor(() => handle.activeStreams() === 0, 1000);
  } finally {
    if (stream1) stream1.req.destroy();
    if (stream2) stream2.req.destroy();
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('e2e: malformed Last-Event-ID falls back to a full replay from 0, HTTP 200, no error', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-resume-e2e-malformed-'));
  let handle;
  let freshStream;
  let malformedStream;
  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });
    handle = await startServer({ port: 0, projectsDir: tmpDir });

    freshStream = openSseStream(handle.port, SLUG, SESSION_ID);
    const freshReady = await freshStream.ready;
    assert.equal(freshReady.statusCode, 200);
    await waitFor(
      () => freshStream.events.some((e) => e.type === 'agent_spawn' && e.agentId === 'deadbeef01'),
      5000
    );
    await sleep(50);
    const freshCount = freshStream.events.length;
    freshStream.req.destroy();
    await waitFor(() => handle.activeStreams() === 0, 1000);

    malformedStream = openSseStream(handle.port, SLUG, SESSION_ID, {
      'Last-Event-ID': 'not-base64!!!',
    });
    const malformedReady = await malformedStream.ready;
    assert.equal(malformedReady.statusCode, 200, 'malformed Last-Event-ID must not produce an error response');

    await waitFor(
      () => malformedStream.events.some((e) => e.type === 'agent_spawn' && e.agentId === 'deadbeef01'),
      5000
    );
    await sleep(50);

    assert.equal(
      malformedStream.events.length,
      freshCount,
      'a malformed resume token must produce the same event count as a fresh connect'
    );

    malformedStream.req.destroy();
    await waitFor(() => handle.activeStreams() === 0, 1000);
  } finally {
    if (freshStream) freshStream.req.destroy();
    if (malformedStream) malformedStream.req.destroy();
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
