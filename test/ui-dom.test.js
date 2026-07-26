import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';

import { parseLine, SessionGraph } from '../lib/parser.js';
import { installDomStub, StubEventSource, StubNotification } from './dom-stub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');
const SLUG = '-home-user-demo';
const SESSION_ID = 'aaaa1111-2222-3333-4444-555566667777';

function loadFixtureEvents() {
  const root = path.join(FIXTURE_PROJECTS_DIR, SLUG);
  const mainFile = path.join(root, `${SESSION_ID}.jsonl`);
  const agentFile = path.join(root, SESSION_ID, 'subagents', 'agent-deadbeef01.jsonl');
  const agentMetaFile = path.join(root, SESSION_ID, 'subagents', 'agent-deadbeef01.meta.json');

  const graph = new SessionGraph(SESSION_ID);
  const events = [];

  for (const rawLine of readFileSync(mainFile, 'utf8').split('\n')) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    events.push(...graph.applyEntry({ kind: 'main' }, entry));
  }

  const meta = JSON.parse(readFileSync(agentMetaFile, 'utf8'));
  events.push(
    ...graph.registerAgent({
      agentId: 'deadbeef01',
      agentType: meta.agentType,
      description: meta.description,
      toolUseId: meta.toolUseId,
    })
  );

  for (const rawLine of readFileSync(agentFile, 'utf8').split('\n')) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    events.push(...graph.applyEntry({ kind: 'agent', agentId: 'deadbeef01' }, entry));
  }

  return events;
}

function setUpDocument(stub) {
  const pickerDiv = stub.document.createElement('div');
  pickerDiv.id = 'picker';
  const sessionDiv = stub.document.createElement('div');
  sessionDiv.id = 'session';
  sessionDiv.hidden = true;
  return { pickerDiv, sessionDiv };
}

async function tick(n = 1) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

test('ui-dom: session view renders two agent columns with correct chip statuses', async () => {
  const stub = installDomStub({
    sessionsResponse: [
      {
        projectSlug: SLUG,
        sessionId: SESSION_ID,
        title: 'Fix the flaky login test',
        cwd: '/home/user/demo',
        mtimeMs: Date.now(),
        sizeBytes: 512,
        live: true,
      },
    ],
  });

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-a`);

    mod.main();
    await tick(3);

    // Navigate picker -> session.
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);

    // Two streams have opened by now: the overview's (mounted on entering
    // `#/` at main()) and the session's (opened on navigating away from
    // it). The session's is the most recently opened.
    assert.equal(StubEventSource.instances.length, 2, 'expected the overview stream plus the session stream opened');
    const source = StubEventSource.instances[StubEventSource.instances.length - 1];
    source.triggerOpen();

    const events = loadFixtureEvents();
    for (const event of events) {
      source.emit(event);
    }

    const sessionDiv = stub.document.getElementById('session');
    const columns = sessionDiv.querySelectorAll('.agent-column');
    assert.equal(columns.length, 2, 'expected two agent columns (main + deadbeef01)');

    const errorChips = sessionDiv.querySelectorAll('.chip-tool.status-error');
    const okChips = sessionDiv.querySelectorAll('.chip-tool.status-ok');
    const runningChips = sessionDiv.querySelectorAll('.chip-tool.status-running');
    assert.equal(errorChips.length, 1, 'expected exactly one error chip (Bash)');
    assert.equal(okChips.length, 2, 'expected two ok chips (Skill, Grep)');
    assert.equal(runningChips.length, 1, 'expected one still-running chip (Agent, no tool_end in fixture)');

    const totalChips = sessionDiv.querySelectorAll('.chip-tool').length;
    assert.equal(totalChips, 4);

    // Feeding the same tool_end twice must not duplicate nodes.
    const bashEnd = events.find((e) => e.type === 'tool_end' && e.name === 'Bash');
    assert.ok(bashEnd, 'fixture must contain a Bash tool_end');
    source.emit(bashEnd);
    source.emit(bashEnd);

    const totalChipsAfterReplay = sessionDiv.querySelectorAll('.chip-tool').length;
    assert.equal(totalChipsAfterReplay, 4, 'duplicate tool_end must not create new chips');
    assert.equal(
      sessionDiv.querySelectorAll('.chip-tool.status-error').length,
      1,
      'duplicate tool_end must not duplicate the error chip either'
    );
  } finally {
    stub.restore();
  }
});

test('ui-dom: clicking a tool chip opens the detail pane showing running state, then live-updates in place on tool_end', async () => {
  const stub = installDomStub({
    sessionsResponse: [
      {
        projectSlug: SLUG,
        sessionId: SESSION_ID,
        title: 'Fix the flaky login test',
        cwd: '/home/user/demo',
        mtimeMs: Date.now(),
        sizeBytes: 512,
        live: true,
      },
    ],
  });

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-c`);

    mod.main();
    await tick(3);

    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);

    // The most recently opened stream is the session's (the overview's
    // opened first, at main()'s initial mount, and was closed on navigating away).
    const source = StubEventSource.instances[StubEventSource.instances.length - 1];
    source.triggerOpen();

    const sessionDiv = stub.document.getElementById('session');

    // Feed a lone tool_start (no matching tool_end yet) so the chip is
    // still running when clicked.
    const toolStart = {
      type: 'tool_start',
      source: 'main',
      ts: '2024-01-01T00:00:00.000Z',
      uuid: 'uuid-assistant-x',
      toolUseId: 'toolu_click_test',
      name: 'Bash',
      input: { command: 'sleep 5' },
    };
    source.emit(toolStart);

    const chip = sessionDiv.querySelector('.chip-tool');
    assert.ok(chip, 'expected a tool chip to have rendered');
    assert.equal(chip.dataset.key, 'toolu_click_test');

    chip.dispatchEvent('click', {});

    const pane = sessionDiv.querySelector('.detail-pane');
    assert.ok(pane, 'expected the detail pane to be present in the DOM');
    assert.equal(pane.hidden, false, 'pane should be visible after a chip click');
    assert.match(pane.textContent, /still running/);
    assert.match(pane.textContent, /sleep 5/);

    // Now complete the tool while the pane is open, without re-clicking.
    const toolEnd = {
      type: 'tool_end',
      source: 'main',
      ts: '2024-01-01T00:00:05.000Z',
      toolUseId: 'toolu_click_test',
      name: 'Bash',
      isError: false,
      result: 'done sleeping',
    };
    source.emit(toolEnd);

    assert.equal(pane.hidden, false, 'pane should remain open across the live update');
    assert.doesNotMatch(pane.textContent, /still running/, 'pane must no longer show the running placeholder');
    assert.match(pane.textContent, /done sleeping/, 'pane must show the live-updated result without a re-click');
  } finally {
    stub.restore();
  }
});

test('ui-dom: agent columns render collapsed boxes with duration + count, header click expands, info button opens agent detail', async () => {
  const stub = installDomStub({
    sessionsResponse: [
      {
        projectSlug: SLUG,
        sessionId: SESSION_ID,
        title: 'Fix the flaky login test',
        cwd: '/home/user/demo',
        mtimeMs: Date.now(),
        sizeBytes: 512,
        live: true,
      },
    ],
  });

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-d`);

    // Pure duration helpers.
    assert.equal(mod.formatDuration(42_000), '42s');
    assert.equal(mod.formatDuration(192_000), '3m 12s');
    assert.equal(mod.formatDuration(2 * 3600_000 + 5 * 60_000), '2h 05m');

    mod.main();
    await tick(3);
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);

    // The most recently opened stream is the session's (the overview's
    // opened first, at main()'s initial mount, and was closed on navigating away).
    const source = StubEventSource.instances[StubEventSource.instances.length - 1];
    source.triggerOpen();
    for (const event of loadFixtureEvents()) source.emit(event);

    const sessionDiv = stub.document.getElementById('session');
    const columns = sessionDiv.querySelectorAll('.agent-column');
    assert.equal(columns.length, 2);

    // Every column starts collapsed; its header still declares what the
    // agent is, plus a duration and item count.
    for (const column of columns) {
      assert.ok(column.classList.contains('collapsed'), 'columns must start collapsed');
      assert.ok(column.querySelector('.agent-header-name').textContent.length > 0);
      assert.match(column.querySelector('.agent-item-count').textContent, /\d+ items?/);
      assert.notEqual(column.querySelector('.agent-duration').textContent, '');
    }

    // Main agent has a still-running Agent tool in the fixture -> ticking.
    const mainColumn = columns.find((c) => c.dataset.source === 'main');
    assert.ok(mainColumn.querySelector('.agent-dot-running'), 'main agent should show a running dot');
    assert.match(mainColumn.querySelector('.agent-duration').textContent, /^running /);

    // The subagent finished all its tools -> frozen elapsed time, idle dot.
    const subColumn = columns.find((c) => c.dataset.source !== 'main');
    assert.ok(subColumn.querySelector('.agent-dot-idle'), 'finished subagent should show an idle dot');

    // Header click expands, second click collapses again.
    const header = mainColumn.querySelector('.agent-header');
    header.dispatchEvent('click', {});
    assert.ok(mainColumn.classList.contains('expanded'), 'header click must expand the column');
    header.dispatchEvent('click', {});
    assert.ok(mainColumn.classList.contains('collapsed'), 'second header click must collapse again');

    // The info button opens the detail pane without toggling expansion.
    const infoBtn = subColumn.querySelector('.agent-header-info');
    infoBtn.dispatchEvent('click', {});
    const pane = sessionDiv.querySelector('.detail-pane');
    assert.equal(pane.hidden, false, 'info button must open the detail pane');
    assert.match(pane.textContent, /Spawn prompt/);
    assert.ok(subColumn.classList.contains('collapsed'), 'info click must not expand the column');
  } finally {
    stub.restore();
  }
});

test('ui-dom: navigating picker -> session -> picker clears every interval and closes every stream', async () => {
  const stub = installDomStub({
    sessionsResponse: [
      {
        projectSlug: SLUG,
        sessionId: SESSION_ID,
        title: 'Fix the flaky login test',
        cwd: '/home/user/demo',
        mtimeMs: Date.now(),
        sizeBytes: 512,
        live: true,
      },
    ],
  });

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-b`);

    mod.main();
    await tick(3);
    assert.equal(stub.intervalCounters.created, 1, 'overview should start exactly one render interval');
    assert.equal(StubEventSource.openCount, 1, 'overview should open exactly one stream');

    // overview -> session (the session view starts its own 1s duration ticker)
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);
    assert.equal(stub.intervalCounters.cleared, 1, 'entering session must clear the overview render interval');
    assert.equal(stub.intervalCounters.created, 2, 'session view should start its duration ticker');
    assert.equal(StubEventSource.closeCount, 1, 'entering session must close the overview stream');
    assert.equal(StubEventSource.openCount, 2, 'entering session must open its own stream');

    // session -> overview
    stub.window.location.hash = '#/';
    await tick(3);
    assert.equal(StubEventSource.closeCount, 2, 'leaving session must close its EventSource');
    assert.equal(stub.intervalCounters.cleared, 2, 'leaving session must clear its duration ticker');
    assert.equal(stub.intervalCounters.created, 3, 'returning to overview should start a fresh render interval');
    assert.equal(StubEventSource.openCount, 3, 'returning to overview should open a fresh stream');

    // overview -> session -> overview again, to be sure repeated navigation
    // does not accumulate anything.
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);
    stub.window.location.hash = '#/';
    await tick(3);

    // The test ends back on the overview, which legitimately keeps exactly
    // one interval alive (its own render timer) and one stream open (its
    // own) -- the invariant under test is that intervals and streams never
    // *accumulate* beyond that single active one.
    assert.equal(StubEventSource.openCount, 5, 'one stream opened per view entered: overview, session, overview, session, overview');
    assert.equal(StubEventSource.closeCount, 4, 'every stream but the final overview one must have closed');
    assert.equal(
      StubEventSource.instances[StubEventSource.instances.length - 1].url,
      '/api/overview',
      'the one stream still open at the end must be the overview stream'
    );
    assert.equal(
      stub.intervalCounters.created - stub.intervalCounters.cleared,
      1,
      'exactly one interval (the current overview render timer) should still be active, none leaked'
    );
    assert.equal(stub.intervalCounters.active.size, 1, 'exactly one interval left active');
  } finally {
    stub.restore();
  }
});

test('ui-dom: re-entering the overview via a picker -> picker hash change does not stack streams or leak intervals', async () => {
  const stub = installDomStub({
    sessionsResponse: [
      {
        projectSlug: SLUG,
        sessionId: SESSION_ID,
        title: 'Fix the flaky login test',
        cwd: '/home/user/demo',
        mtimeMs: Date.now(),
        sizeBytes: 512,
        live: true,
      },
    ],
  });

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-e`);

    mod.main();
    await tick(3);
    assert.equal(StubEventSource.openCount, 1, 'overview should open exactly one stream on mount');
    assert.equal(stub.intervalCounters.active.size, 1, 'overview should start exactly one active interval');

    // Both '#/' and '#/not-a-session-route' parse to the picker route, so
    // this is a picker -> picker transition: hashchange still fires (the
    // stub always fires it on assignment), and route() calls showOverview()
    // again without ever having left the overview.
    stub.window.location.hash = '#/not-a-session-route';
    await tick(3);

    assert.equal(
      StubEventSource.openCount - StubEventSource.closeCount,
      1,
      'exactly one overview stream should be open after a picker -> picker hash change'
    );
    assert.equal(
      stub.intervalCounters.active.size,
      1,
      'exactly one interval should be active after a picker -> picker hash change'
    );
  } finally {
    stub.restore();
  }
});

test('ui-dom: agent headers and skill chips glow deterministically, survive tool_end, cycle on click (with real stopPropagation), persist to localStorage, and reload on remount', async () => {
  const stub = installDomStub({
    sessionsResponse: [
      {
        projectSlug: SLUG,
        sessionId: SESSION_ID,
        title: 'Fix the flaky login test',
        cwd: '/home/user/demo',
        mtimeMs: Date.now(),
        sizeBytes: 512,
        live: true,
      },
    ],
  });

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-glow`);

    mod.main();
    await tick(3);

    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);

    const source = StubEventSource.instances[StubEventSource.instances.length - 1];
    source.triggerOpen();

    // agent_spawn for a subagent typed 'Explore', then a Skill tool_start
    // on it carrying input.skill:'dataviz'.
    source.emit({
      type: 'agent_spawn',
      agentId: 'agent-explore-1',
      agentType: 'Explore',
      description: 'look around',
      parentToolUseId: 'toolu_spawn_1',
    });
    source.emit({
      type: 'tool_start',
      source: 'agent-explore-1',
      ts: '2024-01-01T00:00:00.000Z',
      toolUseId: 'toolu_skill_glow',
      name: 'Skill',
      input: { skill: 'dataviz' },
    });

    const sessionDiv = stub.document.getElementById('session');
    const columns = sessionDiv.querySelectorAll('.agent-column');
    const subColumn = columns.find((c) => c.dataset.source === 'agent-explore-1');
    assert.ok(subColumn, 'expected the Explore subagent column to exist');

    const header = subColumn.querySelector('.agent-header');
    const chip = subColumn.querySelector('.chip-tool');
    assert.ok(chip, 'expected the Skill chip to have rendered');

    function glowClassesOf(node) {
      return node.className.split(/\s+/).filter((c) => /^glow-[0-7]$/.test(c));
    }

    const expectedAgentGlow = `glow-${mod.glowIndex('agent', 'Explore', { agent: {}, skill: {} })}`;
    const expectedSkillGlow = `glow-${mod.glowIndex('skill', 'dataviz', { agent: {}, skill: {} })}`;

    const headerGlowClasses = glowClassesOf(header);
    assert.equal(headerGlowClasses.length, 1, 'header should carry exactly one glow-N class');
    assert.equal(headerGlowClasses[0], expectedAgentGlow);

    const chipGlowClasses = glowClassesOf(chip);
    assert.equal(chipGlowClasses.length, 1, 'skill chip should carry exactly one glow-N class');
    assert.equal(chipGlowClasses[0], expectedSkillGlow);

    // Complete the tool -- patchToolChip must re-apply the glow class, or
    // it vanishes the moment the tool finishes.
    source.emit({
      type: 'tool_end',
      source: 'agent-explore-1',
      ts: '2024-01-01T00:00:05.000Z',
      toolUseId: 'toolu_skill_glow',
      name: 'Skill',
      isError: false,
      result: 'done',
    });
    const chipGlowAfterEnd = glowClassesOf(chip);
    assert.equal(chipGlowAfterEnd.length, 1, 'skill chip must still carry exactly one glow-N class after tool_end');
    assert.equal(chipGlowAfterEnd[0], expectedSkillGlow, 'the glow color must be unchanged by tool_end');

    // Click the header's glow-dot: must cycle the color, must NOT toggle
    // the column's collapsed state (stopPropagation), and must persist
    // the override to localStorage.
    const glowDot = header.querySelector('.glow-dot');
    assert.ok(glowDot, 'expected a glow-dot cycle control in the header');
    assert.ok(subColumn.classList.contains('collapsed'), 'column starts collapsed');

    const oldIdx = Number(expectedAgentGlow.slice('glow-'.length));
    const expectedNextIdx = (oldIdx + 1) % 8;

    glowDot.dispatchEvent('click', {});

    const headerGlowAfterCycle = glowClassesOf(header);
    assert.equal(headerGlowAfterCycle.length, 1, 'exactly one glow-N class after cycling, not two');
    assert.equal(headerGlowAfterCycle[0], `glow-${expectedNextIdx}`, 'clicking the dot must advance the color by one, mod 8');
    assert.ok(subColumn.classList.contains('collapsed'), 'clicking the glow-dot must not toggle the column (stopPropagation)');

    const stored = stub.localStorage.getItem('vcc.glowOverrides');
    assert.ok(stored, 'the override must be persisted to localStorage');
    const parsedStored = JSON.parse(stored);
    assert.equal(parsedStored.agent.Explore, expectedNextIdx);

    // Positive control: clicking the header itself (not the dot) DOES
    // toggle the column -- proves the stub's bubbling path is live, so the
    // negative assertion above actually means something.
    header.dispatchEvent('click', {});
    assert.ok(subColumn.classList.contains('expanded'), 'clicking the header itself must expand the column');
    header.dispatchEvent('click', {});
    assert.ok(subColumn.classList.contains('collapsed'), 'second header click collapses again');

    // Destroy and remount with the same stub storage: the override must
    // still apply via the real load path (loadGlowOverrides(window.localStorage)
    // on the fresh mount), not a shared in-memory variable.
    stub.window.location.hash = '#/';
    await tick(3);
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);

    const source2 = StubEventSource.instances[StubEventSource.instances.length - 1];
    source2.triggerOpen();
    source2.emit({
      type: 'agent_spawn',
      agentId: 'agent-explore-1',
      agentType: 'Explore',
      description: 'look around',
      parentToolUseId: 'toolu_spawn_1',
    });
    source2.emit({
      type: 'tool_start',
      source: 'agent-explore-1',
      ts: '2024-01-01T00:00:00.000Z',
      toolUseId: 'toolu_x',
      name: 'Bash',
      input: { command: 'echo hi' },
    });

    const sessionDiv2 = stub.document.getElementById('session');
    const columns2 = sessionDiv2.querySelectorAll('.agent-column');
    const subColumn2 = columns2.find((c) => c.dataset.source === 'agent-explore-1');
    const header2 = subColumn2.querySelector('.agent-header');
    const header2Glow = glowClassesOf(header2);
    assert.equal(header2Glow.length, 1);
    assert.equal(
      header2Glow[0],
      `glow-${expectedNextIdx}`,
      'the overridden color must persist through a real remount reading window.localStorage, not an in-memory variable'
    );
  } finally {
    stub.restore();
  }
});

test('ui-dom: renderOverview shows one live card, dead sessions as date-grouped history entries, correct stat tiles, a skill row, and click selection', async () => {
  const stub = installDomStub();

  try {
    const pickerDiv = stub.document.createElement('div');
    pickerDiv.id = 'picker';

    const mod = await import(`../public/app.js?t=${Date.now()}-overview-render`);

    const LIVE_ID = SESSION_ID;
    const DEAD_ID = 'bbbb1111-2222-3333-4444-555566667777';

    const model = mod.createOverviewModel();
    mod.applyOverviewEvent(model, {
      type: 'sessions_snapshot',
      sessions: [
        {
          projectSlug: SLUG,
          sessionId: LIVE_ID,
          title: 'Live session',
          cwd: '/home/user/demo',
          mtimeMs: Date.now(),
          sizeBytes: 512,
          live: true,
        },
        {
          projectSlug: SLUG,
          sessionId: DEAD_ID,
          title: 'Dead session',
          cwd: '/home/user/demo2',
          mtimeMs: Date.now() - 3600_000,
          sizeBytes: 256,
          live: false,
        },
      ],
    });

    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: LIVE_ID,
      event: {
        type: 'tool_start',
        source: 'main',
        ts: '2024-01-01T00:00:00.000Z',
        toolUseId: 'toolu_agent_1',
        name: 'Agent',
        input: { description: 'do work' },
      },
    });
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: LIVE_ID,
      event: {
        type: 'agent_spawn',
        agentId: 'agent-explore-1',
        agentType: 'Explore',
        description: 'look around',
        parentToolUseId: 'toolu_agent_1',
      },
    });
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: LIVE_ID,
      event: {
        type: 'tool_start',
        source: 'main',
        ts: '2024-01-01T00:00:01.000Z',
        toolUseId: 'toolu_skill_1',
        name: 'Skill',
        input: { skill: 'dataviz' },
      },
    });

    model.availableSkills = ['dataviz', 'verify'];

    let selected = null;
    mod.renderOverview(pickerDiv, model, (slug, sessionId) => {
      selected = { slug, sessionId };
    });

    const cards = pickerDiv.querySelectorAll('.session-card');
    assert.equal(cards.length, 1, 'only the live session gets a card');
    assert.ok(cards[0].querySelector('.card-title').textContent.includes('Live session'));
    assert.ok(cards[0].querySelector('.card-activity'), 'live card must show a current activity line');

    const subagentRows = cards[0].querySelectorAll('.card-subagent');
    assert.equal(subagentRows.length, 1, 'the running spawn must render a subagent row inside its card');
    assert.match(subagentRows[0].textContent, /Explore/);
    assert.match(subagentRows[0].textContent, /look around/);

    const liveBadges = pickerDiv.querySelectorAll('.live-badge');
    assert.equal(liveBadges.length, 1, 'expected exactly one live badge');

    const statNumbers = pickerDiv.querySelectorAll('.stat-tile-number');
    assert.equal(statNumbers.length, 3);
    assert.equal(statNumbers[0].textContent, '1', 'live sessions tile should read 1');
    assert.equal(statNumbers[1].textContent, '1', 'subagents running tile should read 1');
    assert.equal(statNumbers[2].textContent, '0', 'no usage-bearing events were emitted, so the tokens tile reads 0');

    const skillRows = pickerDiv.querySelectorAll('.skill-row');
    assert.equal(skillRows.length, 2, 'used skill plus installed-but-unused skill');
    assert.match(skillRows[0].textContent, /dataviz/);
    assert.match(skillRows[0].textContent, /1/);
    assert.ok(!skillRows[0].className.includes('skill-row-unused'), 'a used skill must not be dimmed');
    assert.match(skillRows[1].textContent, /verify/);
    assert.ok(skillRows[1].className.includes('skill-row-unused'), 'an unused installed skill renders dimmed at count 0');

    const historyEntries = pickerDiv.querySelectorAll('.history-entry');
    assert.equal(historyEntries.length, 1, 'the dead session must appear as a history entry');
    assert.match(historyEntries[0].textContent, /Dead session/);

    const groupLabels = pickerDiv.querySelectorAll('.history-group-label');
    assert.equal(groupLabels.length, 1);
    // An hour-old session is Today, or Yesterday when the test straddles midnight.
    assert.match(groupLabels[0].textContent, /^(Today|Yesterday)$/);

    historyEntries[0].dispatchEvent('click', {});
    assert.deepEqual(selected, { slug: SLUG, sessionId: DEAD_ID }, 'clicking a history entry must select its slug + sessionId');
  } finally {
    stub.restore();
  }
});

test('ui-dom: renderOverview shows a TOKENS (LIVE) stat tile and a per-card token figure once usage-bearing events land', async () => {
  const stub = installDomStub();

  try {
    const pickerDiv = stub.document.createElement('div');
    pickerDiv.id = 'picker';

    const mod = await import(`../public/app.js?t=${Date.now()}-overview-tokens`);

    const model = mod.createOverviewModel();
    mod.applyOverviewEvent(model, {
      type: 'sessions_snapshot',
      sessions: [
        {
          projectSlug: SLUG,
          sessionId: SESSION_ID,
          title: 'Live session',
          cwd: '/home/user/demo',
          mtimeMs: Date.now(),
          sizeBytes: 512,
          live: true,
        },
      ],
    });

    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: SESSION_ID,
      event: {
        type: 'assistant_text',
        source: 'main',
        ts: '2024-01-01T00:00:00.000Z',
        uuid: 'u1',
        text: 'hi',
        usage: { input: 12000, output: 345, cacheRead: 0, cacheCreate: 0 },
      },
    });

    mod.renderOverview(pickerDiv, model, () => {});

    const statTiles = pickerDiv.querySelectorAll('.stat-tile');
    assert.equal(statTiles.length, 3, 'expected three stat tiles including tokens');

    const statLabels = pickerDiv.querySelectorAll('.stat-tile-label');
    assert.equal(statLabels[2].textContent, 'TOKENS (LIVE)');

    const statNumbers = pickerDiv.querySelectorAll('.stat-tile-number');
    assert.equal(statNumbers[2].textContent, '12.3k', 'formatTokens(12000+345=12345) -> "12.3k"');

    const card = pickerDiv.querySelector('.session-card');
    assert.ok(card, 'the live session must render a card');
    const tokensLine = card.querySelector('.card-tokens');
    assert.ok(tokensLine, 'the card must show a per-session token figure');
    assert.match(tokensLine.textContent, /12\.3k/);
  } finally {
    stub.restore();
  }
});

test('ui-dom: formatTokens covers the compact-notation boundaries', async () => {
  const mod = await import(`../public/app.js?t=${Date.now()}-format-tokens`);

  assert.equal(mod.formatTokens(0), '0');
  assert.equal(mod.formatTokens(999), '999');
  assert.equal(mod.formatTokens(1000), '1k');
  assert.equal(mod.formatTokens(12345), '12.3k');
  assert.equal(mod.formatTokens(1_000_000), '1M');
  assert.equal(mod.formatTokens(4_200_000), '4.2M');
});

test('ui-dom: needs-attention badge only appears for live sessions with a stuck running tool, and clears on tool_end', async () => {
  const stub = installDomStub();

  try {
    const pickerDiv = stub.document.createElement('div');
    pickerDiv.id = 'picker';

    const mod = await import(`../public/app.js?t=${Date.now()}-attention-badge`);

    const LIVE_ID = SESSION_ID;
    const DEAD_ID = 'bbbb1111-2222-3333-4444-555566667777';
    const stuckTs = new Date(Date.now() - 3 * 60 * 1000).toISOString();

    const model = mod.createOverviewModel();
    mod.applyOverviewEvent(model, {
      type: 'sessions_snapshot',
      sessions: [
        { projectSlug: SLUG, sessionId: LIVE_ID, title: 'Live session', cwd: '/home/user/demo', mtimeMs: Date.now(), sizeBytes: 1, live: true },
        { projectSlug: SLUG, sessionId: DEAD_ID, title: 'Dead session', cwd: '/home/user/demo2', mtimeMs: Date.now() - 3600_000, sizeBytes: 1, live: false },
      ],
    });

    // Both the live and the dead session get a running tool stuck 3 minutes
    // in the past -- only the live one may ever render a badge.
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: LIVE_ID,
      event: { type: 'tool_start', source: 'main', ts: stuckTs, toolUseId: 'toolu_stuck_live', name: 'Bash', input: {} },
    });
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: DEAD_ID,
      event: { type: 'tool_start', source: 'main', ts: stuckTs, toolUseId: 'toolu_stuck_dead', name: 'Bash', input: {} },
    });

    mod.renderOverview(pickerDiv, model, () => {});

    const badges = pickerDiv.querySelectorAll('.attention-badge');
    assert.equal(badges.length, 1, 'only the live session with a stuck tool may show the badge');
    assert.equal(badges[0].textContent, 'NEEDS INPUT');

    const liveCard = pickerDiv.querySelector('.session-card');
    assert.ok(liveCard.className.includes('needs-attention'), 'the live card must carry the needs-attention class');

    const historyEntries = pickerDiv.querySelectorAll('.history-entry');
    assert.equal(historyEntries.length, 1, 'the dead session still renders only as a plain history entry');
    assert.equal(
      historyEntries[0].querySelectorAll('.attention-badge').length,
      0,
      'a dead session with an old running item in its model must never render a badge -- liveness is gated at the call site'
    );

    // End the stuck tool on the live session -- the badge must clear on the next render.
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: LIVE_ID,
      event: { type: 'tool_end', source: 'main', ts: new Date().toISOString(), toolUseId: 'toolu_stuck_live', isError: false, result: 'done' },
    });
    mod.renderOverview(pickerDiv, model, () => {});

    assert.equal(pickerDiv.querySelectorAll('.attention-badge').length, 0, 'the badge must clear once the stuck tool ends');
    assert.ok(!pickerDiv.querySelector('.session-card').className.includes('needs-attention'));
  } finally {
    stub.restore();
  }
});

test('ui-dom: opt-in bell toggle persists in localStorage and gates browser notifications to exactly one per attention transition', async () => {
  const stub = installDomStub();

  try {
    const pickerDiv = stub.document.createElement('div');
    pickerDiv.id = 'picker';

    const mod = await import(`../public/app.js?t=${Date.now()}-notify-flow`);

    const model = mod.createOverviewModel();
    mod.applyOverviewEvent(model, {
      type: 'sessions_snapshot',
      sessions: [
        { projectSlug: SLUG, sessionId: SESSION_ID, title: 'Live session', cwd: '/home/user/demo', mtimeMs: Date.now(), sizeBytes: 1, live: true },
      ],
    });

    // A fresh (not yet stuck) running tool.
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: SESSION_ID,
      event: { type: 'tool_start', source: 'main', ts: new Date().toISOString(), toolUseId: 'toolu_a', name: 'Bash', input: {} },
    });

    const glowState = { overrides: {}, storage: stub.localStorage };
    const notifyState = { enabled: false, storage: stub.localStorage, lastAttention: new Map() };

    mod.renderOverview(pickerDiv, model, () => {}, glowState, notifyState);
    assert.equal(StubNotification.instances.length, 0, 'no attention transition has happened yet');

    // Age the running tool past the threshold, as if the clock had moved on
    // with no new events -- while notifications are still opt-out (disabled).
    const key = `${SLUG}/${SESSION_ID}`;
    const runningItemA = model.sessionModels.get(key).agents.get('main').items.find((i) => i.toolUseId === 'toolu_a');
    runningItemA.ts = new Date(Date.now() - 3 * 60 * 1000).toISOString();

    mod.renderOverview(pickerDiv, model, () => {}, glowState, notifyState);
    assert.equal(StubNotification.instances.length, 0, 'with vcc.notify unset, an attention transition fires zero notifications');

    // Toggle the bell on -- the stub grants permission -- and persist the opt-in.
    const bell = pickerDiv.querySelector('.notify-toggle');
    assert.ok(bell, 'expected a bell toggle button in the overview topbar');
    bell.dispatchEvent('click', {});
    await tick(5);

    assert.equal(notifyState.enabled, true, 'granted permission must enable notifications');
    assert.equal(stub.localStorage.getItem('vcc.notify'), '1', 'enabling must persist vcc.notify=1');
    assert.equal(StubNotification.instances.length, 0, 'toggling on alone (attention already true) must not itself fire a notification');

    // Clear the stuck tool, then get a fresh one stuck -- this is a genuine
    // false->true transition with notifications now enabled.
    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: SESSION_ID,
      event: { type: 'tool_end', source: 'main', ts: new Date().toISOString(), toolUseId: 'toolu_a', isError: false, result: 'done' },
    });
    mod.renderOverview(pickerDiv, model, () => {}, glowState, notifyState);
    assert.equal(StubNotification.instances.length, 0, 'clearing attention must not itself fire a notification');

    mod.applyOverviewEvent(model, {
      type: 'session_event',
      slug: SLUG,
      sessionId: SESSION_ID,
      event: {
        type: 'tool_start',
        source: 'main',
        ts: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
        toolUseId: 'toolu_b',
        name: 'Bash',
        input: {},
      },
    });
    mod.renderOverview(pickerDiv, model, () => {}, glowState, notifyState);

    assert.equal(StubNotification.instances.length, 1, 'the false->true transition must fire exactly one notification');
    assert.equal(StubNotification.instances[0].title, 'Claude Code needs input');
    assert.match(StubNotification.instances[0].options.body, /Live session/);

    // A second render with the same still-stuck tool must dedupe.
    mod.renderOverview(pickerDiv, model, () => {}, glowState, notifyState);
    assert.equal(StubNotification.instances.length, 1, 'a second render with the same stuck tool must not fire again');

    // Toggle the bell off -- the key must be removed, no permission dance needed.
    const bellOff = pickerDiv.querySelector('.notify-toggle');
    bellOff.dispatchEvent('click', {});
    await tick(2);

    assert.equal(notifyState.enabled, false, 'toggling off must disable notifications immediately');
    assert.equal(stub.localStorage.getItem('vcc.notify'), null, 'disabling must remove the vcc.notify key');
  } finally {
    stub.restore();
  }
});

// Real wall-clock wait for the overview's 1s coalesced-render tick. There
// are no fake timers in this repo (the dom-stub's setInterval wrapper just
// counts calls to the REAL setInterval), so the only way to observe the
// 'input' handler -> dirty-mark -> coalesced-re-render pipeline is to let a
// real timer fire.
function waitForCoalescedTick() {
  return new Promise((resolve) => setTimeout(resolve, 1100));
}

test('ui-dom: picker filter box narrows the live grid and history panel by title/slug/cwd, unfiltered stat tiles, filter text survives SSE-driven re-renders', async () => {
  const stub = installDomStub();

  try {
    setUpDocument(stub);
    const mod = await import(`../public/app.js?t=${Date.now()}-filter`);

    mod.main();
    await tick(3);

    const overviewSource = StubEventSource.instances[StubEventSource.instances.length - 1];
    assert.equal(overviewSource.url, '/api/overview', 'expected the overview stream to be the most recently opened');

    overviewSource.emit({
      type: 'sessions_snapshot',
      sessions: [
        {
          projectSlug: SLUG,
          sessionId: 'live-a',
          title: 'Fix the tailer bug',
          cwd: '/home/user/demo',
          mtimeMs: Date.now(),
          sizeBytes: 512,
          live: true,
        },
        {
          projectSlug: SLUG,
          sessionId: 'live-b',
          title: 'Refactor auth module',
          cwd: '/home/user/demo2',
          mtimeMs: Date.now(),
          sizeBytes: 512,
          live: true,
        },
        {
          projectSlug: SLUG,
          sessionId: 'hist-a',
          title: 'Tailer polling fix',
          cwd: '/home/user/demo3',
          mtimeMs: Date.now() - 3600_000,
          sizeBytes: 256,
          live: false,
        },
        {
          projectSlug: SLUG,
          sessionId: 'hist-b',
          title: 'Update README',
          cwd: '/home/user/demo4',
          mtimeMs: Date.now() - 3600_000,
          sizeBytes: 256,
          live: false,
        },
      ],
    });

    await waitForCoalescedTick();

    const pickerDiv = stub.document.getElementById('picker');

    let cards = pickerDiv.querySelectorAll('.session-card');
    assert.equal(cards.length, 2, 'both live sessions should render before any filter is applied');
    let historyEntries = pickerDiv.querySelectorAll('.history-entry');
    assert.equal(historyEntries.length, 2, 'both history sessions should render before any filter is applied');

    const statNumbersBefore = pickerDiv.querySelectorAll('.stat-tile-number');
    assert.equal(statNumbersBefore[0].textContent, '2', 'live sessions tile should read 2 before filtering');

    const filterInput = pickerDiv.querySelector('.overview-filter');
    assert.ok(filterInput, 'expected a .overview-filter input in the overview topbar');
    assert.equal(filterInput.value, '', 'filter box starts empty on a fresh mount');

    // Narrow to "tailer" -- matches one live session (title) and one
    // history session (title), case-insensitively.
    filterInput.value = 'TAILER';
    filterInput.dispatchEvent('input', {});
    await waitForCoalescedTick();

    cards = pickerDiv.querySelectorAll('.session-card');
    assert.equal(cards.length, 1, 'only the matching live session should render while filtered');
    assert.match(cards[0].querySelector('.card-title').textContent, /Fix the tailer bug/);

    historyEntries = pickerDiv.querySelectorAll('.history-entry');
    assert.equal(historyEntries.length, 1, 'only the matching history session should render while filtered');
    assert.match(historyEntries[0].textContent, /Tailer polling fix/);

    const statNumbersFiltered = pickerDiv.querySelectorAll('.stat-tile-number');
    assert.equal(statNumbersFiltered[0].textContent, '2', 'the live sessions stat tile must stay unfiltered (still 2)');

    // The rebuilt filter input must keep the typed value across the
    // full-rebuild render.
    const filterInputAfterFilter = pickerDiv.querySelector('.overview-filter');
    assert.equal(filterInputAfterFilter.value, 'TAILER', "the input's value must survive renderOverview's full rebuild");

    // A brand-new SSE event (unrelated to the filter) must not clear it.
    overviewSource.emit({
      type: 'session_event',
      slug: SLUG,
      sessionId: 'live-b',
      event: { type: 'tool_start', source: 'main', ts: new Date().toISOString(), toolUseId: 'toolu_x', name: 'Bash', input: {} },
    });
    await waitForCoalescedTick();

    const filterInputAfterEvent = pickerDiv.querySelector('.overview-filter');
    assert.equal(filterInputAfterEvent.value, 'TAILER', 'filter text must not be lost by a re-render triggered by a new SSE event');
    assert.equal(pickerDiv.querySelectorAll('.session-card').length, 1, 'filtering must still apply after the SSE-driven re-render');

    // Clear the filter -- everything reappears.
    filterInputAfterEvent.value = '';
    filterInputAfterEvent.dispatchEvent('input', {});
    await waitForCoalescedTick();

    cards = pickerDiv.querySelectorAll('.session-card');
    assert.equal(cards.length, 2, 'clearing the filter must bring back both live sessions');
    historyEntries = pickerDiv.querySelectorAll('.history-entry');
    assert.equal(historyEntries.length, 2, 'clearing the filter must bring back both history sessions');

    const statNumbersAfterClear = pickerDiv.querySelectorAll('.stat-tile-number');
    assert.equal(statNumbersAfterClear[0].textContent, '2', 'stat tiles remain unaffected by clearing the filter too');
  } finally {
    stub.restore();
  }
});
