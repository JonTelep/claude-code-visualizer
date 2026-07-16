// test/overview-ui.test.js
//
// Pure reducer/selector claims for the Phase 2 overview dashboard model.
// No DOM stub -- these exercise createOverviewModel/applyOverviewEvent and
// the selectors directly, under plain Node.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createOverviewModel,
  applyOverviewEvent,
  liveSessionCount,
  runningAgentCount,
  skillCountsSorted,
} from '../public/app.js';

const SLUG = '-home-user-demo';
const SESSION_A = 'aaaa1111-2222-3333-4444-555566667777';
const SESSION_B = 'bbbb1111-2222-3333-4444-555566667777';

function snapshotEvent(sessions) {
  return { type: 'sessions_snapshot', sessions };
}

function sessionEvent(slug, sessionId, event) {
  return { type: 'session_event', slug, sessionId, event };
}

test('overview-ui: sessions_snapshot replaces model.sessions wholesale, second wins', () => {
  const model = createOverviewModel();

  const first = [{ projectSlug: SLUG, sessionId: SESSION_A, title: 'first', cwd: '/x', mtimeMs: 1, sizeBytes: 1, live: true }];
  const second = [
    { projectSlug: SLUG, sessionId: SESSION_A, title: 'second-a', cwd: '/x', mtimeMs: 2, sizeBytes: 2, live: false },
    { projectSlug: SLUG, sessionId: SESSION_B, title: 'second-b', cwd: '/y', mtimeMs: 3, sizeBytes: 3, live: true },
  ];

  const change1 = applyOverviewEvent(model, snapshotEvent(first));
  assert.deepEqual(change1, { kind: 'snapshot' });
  assert.deepEqual(model.sessions, first);

  const change2 = applyOverviewEvent(model, snapshotEvent(second));
  assert.deepEqual(change2, { kind: 'snapshot' });
  assert.deepEqual(model.sessions, second, 'the second snapshot must wholly replace the first');
});

test('overview-ui: session_events for two different sessions build two independent per-session models', () => {
  const model = createOverviewModel();

  const toolStartA = {
    type: 'tool_start',
    source: 'main',
    ts: '2024-01-01T00:00:00.000Z',
    toolUseId: 'toolu_a',
    name: 'Bash',
    input: { command: 'echo a' },
  };

  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, toolStartA));

  const keyA = `${SLUG}/${SESSION_A}`;
  const keyB = `${SLUG}/${SESSION_B}`;

  const modelA = model.sessionModels.get(keyA);
  assert.ok(modelA, 'session A must have a per-session model');
  assert.ok(modelA.agents.get('main')._toolIndex.has('toolu_a'), 'the tool_start must land in session A');

  assert.ok(!model.sessionModels.has(keyB), 'session B must not exist yet');

  const toolStartB = {
    type: 'tool_start',
    source: 'main',
    ts: '2024-01-01T00:00:01.000Z',
    toolUseId: 'toolu_b',
    name: 'Bash',
    input: { command: 'echo b' },
  };
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_B, toolStartB));

  const modelB = model.sessionModels.get(keyB);
  assert.ok(modelB, 'session B must now have a per-session model');
  assert.ok(modelB.agents.get('main')._toolIndex.has('toolu_b'));
  assert.ok(!modelB.agents.get('main')._toolIndex.has('toolu_a'), 'session B must not see session A tools');
  assert.ok(!modelA.agents.get('main')._toolIndex.has('toolu_b'), 'session A must not see session B tools');
});

test('overview-ui: skill counting from Skill tool_starts, unknown-skill fallback, non-Skill/tool_end no-ops', () => {
  const model = createOverviewModel();

  function skillStart(toolUseId, skill) {
    const input = skill === undefined ? {} : { skill };
    return {
      type: 'tool_start',
      source: 'main',
      ts: '2024-01-01T00:00:00.000Z',
      toolUseId,
      name: 'Skill',
      input,
    };
  }

  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t1', 'dataviz')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t2', 'dataviz')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t3', 'verify')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t4', undefined)));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t5', '')));

  // Non-Skill tool_start and a tool_end must not touch skillCounts.
  applyOverviewEvent(
    model,
    sessionEvent(SLUG, SESSION_A, {
      type: 'tool_start',
      source: 'main',
      ts: '2024-01-01T00:00:01.000Z',
      toolUseId: 't6',
      name: 'Bash',
      input: { command: 'echo hi' },
    })
  );
  applyOverviewEvent(
    model,
    sessionEvent(SLUG, SESSION_A, {
      type: 'tool_end',
      source: 'main',
      ts: '2024-01-01T00:00:02.000Z',
      toolUseId: 't1',
      name: 'Skill',
      isError: false,
      result: 'ok',
    })
  );

  assert.deepEqual(
    model.skillCounts,
    new Map([
      ['dataviz', 2],
      ['verify', 1],
      ['(unknown)', 2],
    ])
  );
});

test('overview-ui: runningAgentCount counts only running Agent/Task items in main, on live sessions', () => {
  const model = createOverviewModel();

  applyOverviewEvent(
    model,
    snapshotEvent([
      { projectSlug: SLUG, sessionId: SESSION_A, title: 'live', cwd: '/x', mtimeMs: 1, sizeBytes: 1, live: true },
      { projectSlug: SLUG, sessionId: SESSION_B, title: 'dead', cwd: '/y', mtimeMs: 1, sizeBytes: 1, live: false },
    ])
  );

  function toolStart(toolUseId, name, ts) {
    return { type: 'tool_start', source: 'main', ts, toolUseId, name, input: {} };
  }
  function toolEnd(toolUseId, name, ts) {
    return { type: 'tool_end', source: 'main', ts, toolUseId, name, isError: false, result: 'done' };
  }

  // Live session: Agent running, Task running, Bash running (never counts).
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, toolStart('a1', 'Agent', '2024-01-01T00:00:00.000Z')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, toolStart('a2', 'Task', '2024-01-01T00:00:01.000Z')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, toolStart('a3', 'Bash', '2024-01-01T00:00:02.000Z')));

  // Live session: one Agent already completed -> must not count.
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, toolStart('a4', 'Agent', '2024-01-01T00:00:03.000Z')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, toolEnd('a4', 'Agent', '2024-01-01T00:00:04.000Z')));

  // Dead session decoy: a running Agent that must never count because the
  // session is dead per the latest snapshot.
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_B, toolStart('b1', 'Agent', '2024-01-01T00:00:00.000Z')));

  assert.equal(runningAgentCount(model), 2, 'only the two running Agent/Task items on the live session count');
});

test('overview-ui: liveSessionCount on a mixed snapshot', () => {
  const model = createOverviewModel();
  applyOverviewEvent(
    model,
    snapshotEvent([
      { projectSlug: SLUG, sessionId: SESSION_A, title: 'live-1', cwd: '/x', mtimeMs: 1, sizeBytes: 1, live: true },
      { projectSlug: SLUG, sessionId: SESSION_B, title: 'dead', cwd: '/y', mtimeMs: 1, sizeBytes: 1, live: false },
      { projectSlug: SLUG, sessionId: 'cccc', title: 'live-2', cwd: '/z', mtimeMs: 1, sizeBytes: 1, live: true },
    ])
  );
  assert.equal(liveSessionCount(model), 2);
});

test('overview-ui: skillCountsSorted orders by count desc, then name asc on ties', () => {
  const model = createOverviewModel();

  function skillStart(toolUseId, skill) {
    return { type: 'tool_start', source: 'main', ts: '2024-01-01T00:00:00.000Z', toolUseId, name: 'Skill', input: { skill } };
  }

  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t1', 'zeta')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t2', 'alpha')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t3', 'dataviz')));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, skillStart('t4', 'dataviz')));

  assert.deepEqual(skillCountsSorted(model), [
    ['dataviz', 2],
    ['alpha', 1],
    ['zeta', 1],
  ]);
});
