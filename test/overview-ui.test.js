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
  dateGroupLabel,
  groupSessionsByDate,
  runningSubagentTree,
  createModel,
  applyEvent,
  totalTokens,
  needsAttention,
  ATTENTION_AFTER_MS,
  sessionMatchesFilter,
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

test('overview-ui: dateGroupLabel yields Today/Yesterday/short date/dated-with-year', () => {
  // Fixed local reference: noon on 2026-07-16.
  const now = new Date(2026, 6, 16, 12, 0, 0).getTime();

  assert.equal(dateGroupLabel(new Date(2026, 6, 16, 3, 0, 0).getTime(), now), 'Today');
  assert.equal(dateGroupLabel(new Date(2026, 6, 15, 23, 59, 0).getTime(), now), 'Yesterday');
  assert.equal(dateGroupLabel(new Date(2026, 6, 3, 9, 0, 0).getTime(), now), 'Jul 3');
  assert.equal(dateGroupLabel(new Date(2025, 11, 31, 9, 0, 0).getTime(), now), 'Dec 31, 2025');
});

test('overview-ui: groupSessionsByDate sorts newest-first and buckets by local calendar day', () => {
  const now = new Date(2026, 6, 16, 12, 0, 0).getTime();

  function s(id, ms) {
    return { projectSlug: SLUG, sessionId: id, title: id, cwd: '/x', mtimeMs: ms, sizeBytes: 1, live: false };
  }

  const todayEarly = s('today-early', new Date(2026, 6, 16, 8, 0, 0).getTime());
  const todayLate = s('today-late', new Date(2026, 6, 16, 11, 0, 0).getTime());
  const yesterday = s('yesterday', new Date(2026, 6, 15, 20, 0, 0).getTime());
  const older = s('older', new Date(2026, 6, 3, 9, 0, 0).getTime());

  // Deliberately unsorted input.
  const groups = groupSessionsByDate([older, todayEarly, yesterday, todayLate], now);

  assert.deepEqual(
    groups.map((g) => [g.label, g.sessions.map((x) => x.sessionId)]),
    [
      ['Today', ['today-late', 'today-early']],
      ['Yesterday', ['yesterday']],
      ['Jul 3', ['older']],
    ]
  );

  assert.deepEqual(groupSessionsByDate([], now), [], 'empty input yields no groups');
});

test('overview-ui: runningSubagentTree nests sub-subagents under their caller and drops completed spawns', () => {
  const model = createModel();
  const ts = '2024-01-01T00:00:00.000Z';

  // main spawns two subagents; the first spawns a sub-subagent of its own.
  applyEvent(model, { type: 'tool_start', source: 'main', ts, toolUseId: 'spawn_a', name: 'Agent', input: {} });
  applyEvent(model, { type: 'agent_spawn', agentId: 'agent-a', agentType: 'Explore', description: 'look around', parentToolUseId: 'spawn_a' });

  applyEvent(model, { type: 'tool_start', source: 'agent-a', ts, toolUseId: 'spawn_a2', name: 'Agent', input: {} });
  applyEvent(model, { type: 'agent_spawn', agentId: 'agent-a2', agentType: 'Plan', description: 'plan it', parentToolUseId: 'spawn_a2' });

  // Second main spawn already completed -> must not appear.
  applyEvent(model, { type: 'tool_start', source: 'main', ts, toolUseId: 'spawn_b', name: 'Agent', input: {} });
  applyEvent(model, { type: 'agent_spawn', agentId: 'agent-b', agentType: 'claude', description: 'done already', parentToolUseId: 'spawn_b' });
  applyEvent(model, { type: 'tool_end', source: 'main', ts, toolUseId: 'spawn_b', name: 'Agent', isError: false, result: 'ok' });

  assert.deepEqual(runningSubagentTree(model), [
    {
      source: 'agent-a',
      agentType: 'Explore',
      description: 'look around',
      children: [{ source: 'agent-a2', agentType: 'Plan', description: 'plan it', children: [] }],
    },
  ]);

  assert.deepEqual(runningSubagentTree(null), [], 'a missing session model yields an empty forest');
  assert.deepEqual(runningSubagentTree(createModel()), [], 'an empty session model yields an empty forest');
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

test('overview-ui: assistant_text usage accumulates per session; sessions without usage contribute 0', () => {
  const model = createOverviewModel();

  function assistantText(uuid, usage) {
    const event = { type: 'assistant_text', source: 'main', ts: '2024-01-01T00:00:00.000Z', uuid, text: 'hi' };
    if (usage !== undefined) event.usage = usage;
    return event;
  }

  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, assistantText('u1', { input: 1000, output: 200, cacheRead: 0, cacheCreate: 0 })));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, assistantText('u2', { input: 500, output: 50, cacheRead: 0, cacheCreate: 0 })));

  // No usage on this session at all -- it must simply not appear in model.tokens.
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_B, assistantText('u3', undefined)));

  const keyA = `${SLUG}/${SESSION_A}`;
  const keyB = `${SLUG}/${SESSION_B}`;

  assert.deepEqual(model.tokens.get(keyA), { input: 1500, output: 250 });
  assert.equal(model.tokens.has(keyB), false, 'a session with no usage-bearing events must not gain a tokens entry');
});

test('overview-ui: totalTokens sums live sessions only, excluding dead sessions even with stale token data', () => {
  const model = createOverviewModel();

  applyOverviewEvent(
    model,
    snapshotEvent([
      { projectSlug: SLUG, sessionId: SESSION_A, title: 'live', cwd: '/x', mtimeMs: 1, sizeBytes: 1, live: true },
      { projectSlug: SLUG, sessionId: SESSION_B, title: 'dead', cwd: '/y', mtimeMs: 1, sizeBytes: 1, live: false },
    ])
  );

  function assistantText(uuid, usage) {
    return { type: 'assistant_text', source: 'main', ts: '2024-01-01T00:00:00.000Z', uuid, text: 'hi', usage };
  }

  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_A, assistantText('u1', { input: 1000, output: 200, cacheRead: 0, cacheCreate: 0 })));
  applyOverviewEvent(model, sessionEvent(SLUG, SESSION_B, assistantText('u2', { input: 9000, output: 9000, cacheRead: 0, cacheCreate: 0 })));

  assert.deepEqual(totalTokens(model), { input: 1000, output: 200 }, 'the dead session must be excluded even though it has token data');
});

test('overview-ui: skillCountsSorted merges availableSkills as zero-count rows, used skills unaffected', () => {
  const model = createOverviewModel();

  applyOverviewEvent(
    model,
    sessionEvent(SLUG, SESSION_A, {
      type: 'tool_start',
      source: 'main',
      ts: '2024-01-01T00:00:00.000Z',
      toolUseId: 't1',
      name: 'Skill',
      input: { skill: 'dataviz' },
    })
  );

  // 'dataviz' is both installed and used: the used count must win, not 0.
  model.availableSkills = ['verify', 'dataviz', 'alpha'];

  assert.deepEqual(skillCountsSorted(model), [
    ['dataviz', 1],
    ['alpha', 0],
    ['verify', 0],
  ]);
});

test('overview-ui: needsAttention scans running-item age only, deliberately ignoring liveness', () => {
  const now = Date.parse('2024-01-01T00:10:00.000Z');

  // A running item aged 3 minutes past the threshold -> true.
  const stuckModel = createModel();
  applyEvent(stuckModel, {
    type: 'tool_start',
    source: 'main',
    ts: '2024-01-01T00:07:00.000Z', // 3 minutes before `now`
    toolUseId: 't1',
    name: 'Bash',
    input: {},
  });
  assert.equal(needsAttention(stuckModel, now), true, 'a running item older than ATTENTION_AFTER_MS must flag attention');

  // A running item aged only 1 minute -> false.
  const freshModel = createModel();
  applyEvent(freshModel, {
    type: 'tool_start',
    source: 'main',
    ts: '2024-01-01T00:09:00.000Z', // 1 minute before `now`
    toolUseId: 't2',
    name: 'Bash',
    input: {},
  });
  assert.equal(needsAttention(freshModel, now), false, 'a running item younger than ATTENTION_AFTER_MS must not flag attention');

  // Only settled (non-running) items, however old -> false.
  const settledModel = createModel();
  applyEvent(settledModel, {
    type: 'tool_start',
    source: 'main',
    ts: '2024-01-01T00:00:00.000Z',
    toolUseId: 't3',
    name: 'Bash',
    input: {},
  });
  applyEvent(settledModel, {
    type: 'tool_end',
    source: 'main',
    ts: '2024-01-01T00:00:05.000Z',
    toolUseId: 't3',
    isError: false,
    result: 'ok',
  });
  assert.equal(needsAttention(settledModel, now), false, 'a settled item must never flag attention, no matter its age');

  // Exactly at the boundary is not "more than" the threshold -> false.
  const boundaryModel = createModel();
  applyEvent(boundaryModel, {
    type: 'tool_start',
    source: 'main',
    ts: new Date(now - ATTENTION_AFTER_MS).toISOString(),
    toolUseId: 't4',
    name: 'Bash',
    input: {},
  });
  assert.equal(needsAttention(boundaryModel, now), false, 'exactly ATTENTION_AFTER_MS is not "more than" the threshold');

  // needsAttention takes no opinion on liveness -- it has no `live` field
  // to consult; that gate belongs entirely to the call site.
  assert.equal('live' in stuckModel, false, 'session models must carry no live field');
});

test('overview-ui: sessionMatchesFilter -- empty filter, title/slug/cwd match case-insensitively, no-match, null title', () => {
  const session = {
    projectSlug: SLUG,
    sessionId: SESSION_A,
    title: 'Fix the tailer bug',
    cwd: '/home/user/demo',
  };

  assert.equal(sessionMatchesFilter(session, ''), true, 'empty filter matches everything');
  assert.equal(sessionMatchesFilter(session, 'TAILER'), true, 'title match is case-insensitive');
  assert.equal(sessionMatchesFilter(session, 'home-user-demo'), true, 'slug match');
  assert.equal(sessionMatchesFilter(session, '/HOME/user/DEMO'), true, 'cwd match is case-insensitive');
  assert.equal(sessionMatchesFilter(session, 'nonexistent'), false, 'no match returns false');

  const noTitle = { projectSlug: SLUG, sessionId: SESSION_B, title: null, cwd: '/home/user/demo' };
  assert.equal(sessionMatchesFilter(noTitle, ''), true, 'empty filter still matches with null title');
  assert.equal(sessionMatchesFilter(noTitle, 'anything'), false, 'null title handled without throwing, no match');
  assert.equal(sessionMatchesFilter(noTitle, 'demo'), true, 'cwd still matches when title is null');
});
