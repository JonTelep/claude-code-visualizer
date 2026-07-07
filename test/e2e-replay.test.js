import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp, rm, appendFile, writeFile, cp } from 'node:fs/promises';

import { startServer } from '../server.js';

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

/**
 * Open an SSE connection with plain http.get and incrementally parse
 * `data: <json>\n\n` frames into `events` as they arrive.
 * @returns {{req: import('node:http').ClientRequest, events: Array<object>, ready: Promise<void>}}
 */
function openSseStream(port, slug, sessionId) {
  const events = [];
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
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                events.push(JSON.parse(line.slice('data: '.length)));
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

  return { req, events, ready };
}

/**
 * Assert that `matchers` (predicate functions) all match, in order, as a
 * subsequence of `events`. A test that only counted events could pass with
 * the ordering (or the main<->agent join) silently broken; this cannot.
 */
function assertOrderedSubsequence(events, matchers, message) {
  let matcherIndex = 0;
  for (const event of events) {
    if (matcherIndex >= matchers.length) break;
    if (matchers[matcherIndex](event)) {
      matcherIndex += 1;
    }
  }
  assert.equal(matcherIndex, matchers.length, message || 'expected ordered subsequence not found');
}

// This is the phase's flagship, non-negotiable test: append-only transcript
// growth (including brand-new subagent files appearing mid-session) must
// reach a connected SSE client quickly, exactly once, and in order. It must
// stay green forever.
test('e2e: appended transcript lines reach the SSE stream within 2s', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-e2e-'));
  let handle;
  let stream;

  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });

    handle = await startServer({ port: 0, projectsDir: tmpDir });

    stream = openSseStream(handle.port, SLUG, SESSION_ID);
    const { statusCode } = await stream.ready;
    assert.equal(statusCode, 200);

    // --- Phase 1: full replay of the fixture, in the expected order ---
    const replayLanded = await waitFor(
      () => stream.events.some((e) => e.type === 'agent_spawn' && e.agentId === 'deadbeef01'),
      5000
    );
    assert.ok(replayLanded, 'replay did not produce the fixture agent_spawn in time');
    // give the (synchronous, same-tick) agent-transcript tail a beat to land too
    await sleep(50);

    assertOrderedSubsequence(
      stream.events,
      [
        (e) => e.type === 'session_title' && e.title === 'Fix the flaky login test',
        (e) => e.type === 'prompt' && e.source === 'main',
        (e) => e.type === 'tool_start' && e.name === 'Bash',
        (e) => e.type === 'tool_start' && e.name === 'Skill',
        (e) => e.type === 'tool_end' && e.name === 'Bash',
        (e) => e.type === 'tool_end' && e.name === 'Skill',
        (e) => e.type === 'tool_start' && e.name === 'Agent',
        (e) => e.type === 'agent_spawn' && e.parentToolUseId === 'toolu_fixture_agent_1',
      ],
      'replay events must appear in the fixture order'
    );

    // --- Phase 2: live tail of an appended main-transcript line ---
    const mainFilePath = path.join(tmpDir, SLUG, `${SESSION_ID}.jsonl`);
    const liveAssistantLine =
      JSON.stringify({
        parentUuid: 'u-0005',
        isSidechain: false,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading the spec file directly.' },
            {
              type: 'tool_use',
              id: 'toolu_live_1',
              name: 'Read',
              input: { file_path: '/home/user/demo/login.spec.js' },
            },
          ],
        },
        uuid: 'u-0006',
        timestamp: '2026-07-01T10:00:25.000Z',
        sessionId: SESSION_ID,
        cwd: '/home/user/demo',
        version: '2.1.180',
      }) + '\n';

    const liveWriteStart = Date.now();
    await appendFile(mainFilePath, liveAssistantLine);

    const gotLiveToolStart = await waitFor(
      () => stream.events.some((e) => e.type === 'tool_start' && e.toolUseId === 'toolu_live_1'),
      2000
    );
    const liveToolStartElapsed = Date.now() - liveWriteStart;
    assert.ok(gotLiveToolStart, 'live tool_start did not arrive');
    assert.ok(
      liveToolStartElapsed < 2000,
      `live tool_start took ${liveToolStartElapsed}ms, expected < 2000ms`
    );

    // --- Phase 3: live tail of a brand-new subagent appearing mid-session ---
    const subagentsDir = path.join(tmpDir, SLUG, SESSION_ID, 'subagents');
    const newAgentSpawnStart = Date.now();
    await writeFile(
      path.join(subagentsDir, 'agent-cafe02.meta.json'),
      JSON.stringify({
        agentType: 'general-purpose',
        description: 'Second opinion on the fix',
        toolUseId: 'toolu_live_1',
      })
    );
    await writeFile(
      path.join(subagentsDir, 'agent-cafe02.jsonl'),
      JSON.stringify({
        parentUuid: null,
        isSidechain: true,
        agentId: 'cafe02',
        type: 'user',
        message: { role: 'user', content: 'Second opinion on the fix' },
        uuid: 'b-0001',
        timestamp: '2026-07-01T10:00:30.000Z',
        sessionId: SESSION_ID,
        cwd: '/home/user/demo',
        version: '2.1.180',
      }) + '\n'
    );

    const gotNewAgentSpawn = await waitFor(
      () => stream.events.some((e) => e.type === 'agent_spawn' && e.agentId === 'cafe02'),
      2000
    );
    const newAgentSpawnElapsed = Date.now() - newAgentSpawnStart;
    assert.ok(gotNewAgentSpawn, 'agent_spawn for the new subagent did not arrive');
    assert.ok(
      newAgentSpawnElapsed < 2000,
      `agent_spawn took ${newAgentSpawnElapsed}ms, expected < 2000ms`
    );

    // --- Phase 4: offsets-only-forward invariant -- no duplicate re-emission ---
    // Keep the stream open across >= 2 more poll ticks (500ms each) and
    // confirm nothing was re-emitted by a tailer that re-reads from byte 0.
    await sleep(1200);

    const liveToolStarts = stream.events.filter(
      (e) => e.type === 'tool_start' && e.toolUseId === 'toolu_live_1'
    );
    const newAgentSpawns = stream.events.filter(
      (e) => e.type === 'agent_spawn' && e.agentId === 'cafe02'
    );
    assert.equal(liveToolStarts.length, 1, 'expected exactly one live tool_start, got a duplicate');
    assert.equal(newAgentSpawns.length, 1, 'expected exactly one new agent_spawn, got a duplicate');

    // --- Phase 5: clean teardown ---
    stream.req.destroy();

    const drainedToZero = await waitFor(() => handle.activeStreams() === 0, 1000);
    assert.ok(drainedToZero, 'activeStreams() did not reach 0 -- tailer.stop() likely did not run');
  } finally {
    if (handle) {
      await new Promise((resolve) => handle.server.close(resolve));
    }
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('rejects path traversal in stream params and static paths', async () => {
  let handle;
  try {
    handle = await startServer({ port: 0, projectsDir: FIXTURE_PROJECTS_DIR });

    const streamStatus = await new Promise((resolve, reject) => {
      http
        .get(
          {
            host: '127.0.0.1',
            port: handle.port,
            path: '/api/stream?slug=..%2F..&session=x',
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        )
        .on('error', reject);
    });
    assert.equal(streamStatus, 404);

    const dotDotStatus = await new Promise((resolve, reject) => {
      http
        .get(
          {
            host: '127.0.0.1',
            port: handle.port,
            path: '/../etc/passwd',
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        )
        .on('error', reject);
    });
    assert.equal(dotDotStatus, 404);

    const encodedTraversalStatus = await new Promise((resolve, reject) => {
      http
        .get(
          {
            host: '127.0.0.1',
            port: handle.port,
            path: '/..%2F..%2F..%2Fetc%2Fpasswd',
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        )
        .on('error', reject);
    });
    assert.equal(encodedTraversalStatus, 404);
  } finally {
    if (handle) {
      await new Promise((resolve) => handle.server.close(resolve));
    }
  }
});
