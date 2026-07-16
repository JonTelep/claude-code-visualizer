import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp, rm, appendFile, cp, copyFile, utimes } from 'node:fs/promises';

import { startServer } from '../server.js';
import { createOverviewAggregator } from '../lib/overview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');

const SLUG = '-home-user-demo';
const LIVE_SESSION_ID = 'aaaa1111-2222-3333-4444-555566667777';
const DEAD_SESSION_ID = 'bbbb1111-2222-3333-4444-555566667777';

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
function openSseStream(port, pathname) {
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
      path: pathname,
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
 * subsequence of `events`.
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

// This is Phase 2's flagship, non-negotiable test: a single overview stream
// must aggregate periodic session snapshots plus every live session's
// wrapped events, deliver appended lines quickly, never duplicate, and never
// tail a dead session. It must stay green forever.
test('e2e: overview stream aggregates live sessions and delivers appended events within 2s', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-overview-e2e-'));
  let handle;
  let stream;

  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });

    // Add a second, dead session: copy of the main fixture transcript, no
    // subagents dir, mtime pushed 10 minutes into the past.
    const liveMainFilePath = path.join(tmpDir, SLUG, `${LIVE_SESSION_ID}.jsonl`);
    const deadMainFilePath = path.join(tmpDir, SLUG, `${DEAD_SESSION_ID}.jsonl`);
    await copyFile(liveMainFilePath, deadMainFilePath);
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(deadMainFilePath, tenMinutesAgo, tenMinutesAgo);

    handle = await startServer({ port: 0, projectsDir: tmpDir });

    stream = openSseStream(handle.port, '/api/overview');
    const { statusCode } = await stream.ready;
    assert.equal(statusCode, 200);

    // --- Assertion 1: sessions_snapshot lists both, with correct liveness ---
    const gotSnapshot = await waitFor(
      () => stream.events.some((e) => e.type === 'sessions_snapshot'),
      5000
    );
    assert.ok(gotSnapshot, 'sessions_snapshot did not arrive');

    const snapshot = stream.events.find((e) => e.type === 'sessions_snapshot');
    const liveEntry = snapshot.sessions.find((s) => s.sessionId === LIVE_SESSION_ID);
    const deadEntry = snapshot.sessions.find((s) => s.sessionId === DEAD_SESSION_ID);
    assert.ok(liveEntry, 'live session missing from snapshot');
    assert.ok(deadEntry, 'dead session missing from snapshot');
    assert.equal(liveEntry.live, true, 'live session should be live:true');
    assert.equal(deadEntry.live, false, 'dead session should be live:false');

    // --- Assertion 2: wrapped replay events for the live session, in order ---
    const replayLanded = await waitFor(
      () =>
        stream.events.some(
          (e) =>
            e.type === 'session_event' &&
            e.event.type === 'agent_spawn' &&
            e.event.agentId === 'deadbeef01'
        ),
      5000
    );
    assert.ok(replayLanded, 'replay did not produce the fixture agent_spawn in time');
    await sleep(50);

    const liveWrapped = stream.events.filter(
      (e) => e.type === 'session_event' && e.sessionId === LIVE_SESSION_ID
    );
    for (const e of liveWrapped) {
      assert.equal(e.slug, SLUG, 'wrapped event carries wrong slug');
      assert.equal(e.sessionId, LIVE_SESSION_ID, 'wrapped event carries wrong sessionId');
    }

    assertOrderedSubsequence(
      liveWrapped.map((e) => e.event),
      [
        (ev) => ev.type === 'session_title' && ev.title === 'Fix the flaky login test',
        (ev) => ev.type === 'prompt' && ev.source === 'main',
        (ev) => ev.type === 'tool_start' && ev.name === 'Bash',
        (ev) => ev.type === 'tool_start' && ev.name === 'Skill',
        (ev) => ev.type === 'tool_end' && ev.name === 'Bash',
        (ev) => ev.type === 'tool_end' && ev.name === 'Skill',
        (ev) => ev.type === 'tool_start' && ev.name === 'Agent',
        (ev) => ev.type === 'agent_spawn' && ev.parentToolUseId === 'toolu_fixture_agent_1',
      ],
      'wrapped inner replay events must appear in the fixture order'
    );

    // --- Assertion 3: live-appended event arrives wrapped within 2s ---
    const liveAssistantLine =
      JSON.stringify({
        parentUuid: 'u-0005',
        isSidechain: false,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Invoking the dataviz skill.' },
            {
              type: 'tool_use',
              id: 'toolu_overview_live_1',
              name: 'Skill',
              input: { skill: 'dataviz' },
            },
          ],
        },
        uuid: 'u-0006',
        timestamp: '2026-07-01T10:00:25.000Z',
        sessionId: LIVE_SESSION_ID,
        cwd: '/home/user/demo',
        version: '2.1.180',
      }) + '\n';

    const liveWriteStart = Date.now();
    await appendFile(liveMainFilePath, liveAssistantLine);

    const gotLiveToolStart = await waitFor(
      () =>
        stream.events.some(
          (e) =>
            e.type === 'session_event' &&
            e.event.type === 'tool_start' &&
            e.event.toolUseId === 'toolu_overview_live_1'
        ),
      2000
    );
    const liveToolStartElapsed = Date.now() - liveWriteStart;
    assert.ok(gotLiveToolStart, 'live wrapped tool_start did not arrive');
    assert.ok(
      liveToolStartElapsed < 2000,
      `live wrapped tool_start took ${liveToolStartElapsed}ms, expected < 2000ms`
    );

    // --- Assertion 4: no duplicates, and the dead session was never tailed ---
    await sleep(1200);

    const liveToolStarts = stream.events.filter(
      (e) =>
        e.type === 'session_event' &&
        e.event.type === 'tool_start' &&
        e.event.toolUseId === 'toolu_overview_live_1'
    );
    assert.equal(liveToolStarts.length, 1, 'expected exactly one wrapped live tool_start, got a duplicate');

    const deadSessionEvents = stream.events.filter(
      (e) => e.type === 'session_event' && e.sessionId === DEAD_SESSION_ID
    );
    assert.equal(deadSessionEvents.length, 0, 'dead session must never be tailed');

    // --- Assertion 5: clean teardown ---
    stream.req.destroy();

    const drainedToZero = await waitFor(() => handle.activeStreams() === 0, 1000);
    assert.ok(drainedToZero, 'activeStreams() did not reach 0 -- aggregator.stop() likely did not run');
  } finally {
    if (handle) {
      await new Promise((resolve) => handle.server.close(resolve));
    }
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('stop() is idempotent and halts all polling', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-overview-stop-'));
  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });

    let eventCount = 0;
    const aggregator = createOverviewAggregator({
      projectsDir: tmpDir,
      onEvent() {
        eventCount += 1;
      },
    });

    aggregator.start();

    const gotFirstEvent = await waitFor(() => eventCount > 0, 2000);
    assert.ok(gotFirstEvent, 'expected at least one onEvent call after start()');

    assert.doesNotThrow(() => {
      aggregator.stop();
      aggregator.stop();
    });

    const countAfterStop = eventCount;
    await sleep(2200); // must exceed SESSIONS_POLL_INTERVAL_MS (2000ms)

    assert.equal(
      eventCount,
      countAfterStop,
      'onEvent was called after stop() -- polling was not halted'
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
