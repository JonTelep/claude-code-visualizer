import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';

import { parseLine, SessionGraph } from '../lib/parser.js';
import { installDomStub, StubEventSource } from './dom-stub.js';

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

    assert.equal(StubEventSource.instances.length, 1, 'expected exactly one EventSource opened');
    const source = StubEventSource.instances[0];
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

    const source = StubEventSource.instances[0];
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

    const source = StubEventSource.instances[0];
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
    assert.equal(stub.intervalCounters.created, 1, 'picker should start exactly one interval');

    // picker -> session (the session view starts its own 1s duration ticker)
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);
    assert.equal(stub.intervalCounters.cleared, 1, 'entering session must clear the picker interval');
    assert.equal(stub.intervalCounters.created, 2, 'session view should start its duration ticker');
    assert.equal(StubEventSource.instances.length, 1);

    // session -> picker
    stub.window.location.hash = '#/';
    await tick(3);
    assert.equal(StubEventSource.closeCount, 1, 'leaving session must close its EventSource');
    assert.equal(stub.intervalCounters.cleared, 2, 'leaving session must clear its duration ticker');
    assert.equal(stub.intervalCounters.created, 3, 'returning to picker should start a fresh interval');

    // picker -> session -> picker again, to be sure repeated navigation
    // does not accumulate anything.
    stub.window.location.hash = mod.sessionHash(SLUG, SESSION_ID);
    await tick(3);
    stub.window.location.hash = '#/';
    await tick(3);

    // The test ends back on the picker, which legitimately keeps exactly
    // one interval alive (its own poll timer) -- the invariant under test
    // is that intervals never *accumulate* beyond that single active one,
    // and that every stream, since none is open while on the picker, was
    // fully closed.
    assert.equal(
      stub.intervalCounters.created - stub.intervalCounters.cleared,
      1,
      'exactly one interval (the current picker poll) should still be active, none leaked'
    );
    assert.equal(
      StubEventSource.openCount,
      StubEventSource.closeCount,
      'every EventSource opened must eventually be closed'
    );
  } finally {
    stub.restore();
  }
});
