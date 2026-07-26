import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { parseLine, SessionGraph } from '../lib/parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'sample-project', '-home-user-demo');
const MAIN_FILE = path.join(
  FIXTURE_ROOT,
  'aaaa1111-2222-3333-4444-555566667777.jsonl'
);
const AGENT_FILE = path.join(
  FIXTURE_ROOT,
  'aaaa1111-2222-3333-4444-555566667777',
  'subagents',
  'agent-deadbeef01.jsonl'
);
const AGENT_META_FILE = path.join(
  FIXTURE_ROOT,
  'aaaa1111-2222-3333-4444-555566667777',
  'subagents',
  'agent-deadbeef01.meta.json'
);

function readLines(filePath) {
  return readFileSync(filePath, 'utf8').split('\n');
}

test('main fixture yields events in the exact expected order', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(MAIN_FILE);

  const allEvents = [];
  let nullCount = 0;
  let totalLinesWithContent = 0;

  for (const rawLine of lines) {
    if (rawLine.trim() === '') continue;
    totalLinesWithContent += 1;
    const entry = parseLine(rawLine);
    if (entry === null) {
      nullCount += 1;
      continue;
    }
    const events = graph.applyEntry({ kind: 'main' }, entry);
    allEvents.push(...events);
  }

  // The deliberately truncated garbage line must parse to null.
  assert.equal(nullCount, 1, 'exactly one garbage line should fail to parse');
  assert.ok(totalLinesWithContent > 0);

  const typeNamePairs = allEvents.map((e) => [e.type, e.name ?? null]);
  assert.deepEqual(typeNamePairs, [
    ['session_title', null],
    ['prompt', null],
    ['assistant_text', null],
    ['tool_start', 'Bash'],
    ['tool_start', 'Skill'],
    ['tool_end', 'Bash'],
    ['tool_end', 'Skill'],
    ['tool_start', 'Agent'],
  ]);
});

test('mode / file-history-snapshot / unknown types produce zero events; unknown types never throw', () => {
  const graph = new SessionGraph('s');

  const modeEvents = graph.applyEntry({ kind: 'main' }, {
    type: 'mode',
    mode: 'default',
    sessionId: 's',
  });
  assert.deepEqual(modeEvents, []);

  const snapshotEvents = graph.applyEntry({ kind: 'main' }, {
    type: 'file-history-snapshot',
    messageId: 'm-1',
    snapshot: {},
    isSnapshotUpdate: false,
  });
  assert.deepEqual(snapshotEvents, []);

  assert.doesNotThrow(() => {
    const unknownEvents = graph.applyEntry({ kind: 'main' }, { type: 'totally-new-type' });
    assert.deepEqual(unknownEvents, []);
  });
});

test('garbage line parses to null', () => {
  assert.equal(parseLine('{"type":"assist'), null);
  assert.equal(parseLine(''), null);
  assert.equal(parseLine('   '), null);
});

test('Bash tool_end is an error and its result includes the image placeholder; Skill tool_end is not an error; names are joined from tool_start', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(MAIN_FILE).filter((l) => l.trim() !== '');

  const events = [];
  for (const rawLine of lines) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    events.push(...graph.applyEntry({ kind: 'main' }, entry));
  }

  const toolEnds = events.filter((e) => e.type === 'tool_end');
  assert.equal(toolEnds.length, 2);

  const bashEnd = toolEnds.find((e) => e.toolUseId === 'toolu_bash_1');
  const skillEnd = toolEnds.find((e) => e.toolUseId === 'toolu_skill_1');

  assert.ok(bashEnd);
  assert.ok(skillEnd);

  assert.equal(bashEnd.isError, true);
  assert.equal(bashEnd.name, 'Bash');
  assert.ok(bashEnd.result.includes('1 failing: login.spec.js timeout'));
  assert.ok(bashEnd.result.includes('[image block]'));

  assert.equal(skillEnd.isError, false);
  assert.equal(skillEnd.name, 'Skill');
});

test('tool_start for the Skill call carries input.skill untruncated', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(MAIN_FILE).filter((l) => l.trim() !== '');

  const events = [];
  for (const rawLine of lines) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    events.push(...graph.applyEntry({ kind: 'main' }, entry));
  }

  const skillStart = events.find(
    (e) => e.type === 'tool_start' && e.toolUseId === 'toolu_skill_1'
  );
  assert.ok(skillStart);
  assert.equal(skillStart.input.skill, 'fable-prompts');
  assert.equal(skillStart.input.args, 'review login test flakiness');
});

test('registerAgent emits agent_spawn with parentToolUseId, and is idempotent per agentId', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const meta = JSON.parse(readFileSync(AGENT_META_FILE, 'utf8'));

  const firstCall = graph.registerAgent({
    agentId: 'deadbeef01',
    agentType: meta.agentType,
    description: meta.description,
    toolUseId: meta.toolUseId,
  });

  assert.equal(firstCall.length, 1);
  assert.equal(firstCall[0].type, 'agent_spawn');
  assert.equal(firstCall[0].agentId, 'deadbeef01');
  assert.equal(firstCall[0].parentToolUseId, 'toolu_fixture_agent_1');
  assert.equal(firstCall[0].source, 'main');
  assert.equal(firstCall[0].ts, null);

  const secondCall = graph.registerAgent({
    agentId: 'deadbeef01',
    agentType: meta.agentType,
    description: meta.description,
    toolUseId: meta.toolUseId,
  });
  assert.deepEqual(secondCall, []);
});

test('subagent fixture lines applied with an agent source carry that agentId as source', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(AGENT_FILE).filter((l) => l.trim() !== '');

  const events = [];
  for (const rawLine of lines) {
    const entry = parseLine(rawLine);
    assert.ok(entry !== null, 'agent fixture lines must all parse');
    events.push(...graph.applyEntry({ kind: 'agent', agentId: 'deadbeef01' }, entry));
  }

  assert.ok(events.length > 0);
  for (const event of events) {
    assert.equal(event.source, 'deadbeef01');
  }

  const types = events.map((e) => e.type);
  assert.deepEqual(types, ['prompt', 'assistant_text', 'tool_start', 'tool_end']);
});

test('tool_result with no prior matching tool_use still emits tool_end with name:null', () => {
  const graph = new SessionGraph('s');
  const entry = {
    parentUuid: null,
    isSidechain: false,
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_never_seen',
          content: 'orphaned result',
        },
      ],
    },
    uuid: 'u-orphan',
    timestamp: '2026-07-01T10:00:40.000Z',
    sessionId: 's',
    cwd: '/home/user/demo',
    version: '2.1.180',
  };

  const events = graph.applyEntry({ kind: 'main' }, entry);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'tool_end');
  assert.equal(events[0].name, null);
  assert.equal(events[0].toolUseId, 'toolu_never_seen');
  assert.equal(events[0].isError, false);
});

test('snapshot().events length equals the total number of events returned across all calls', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const mainLines = readLines(MAIN_FILE).filter((l) => l.trim() !== '');
  const agentLines = readLines(AGENT_FILE).filter((l) => l.trim() !== '');
  const meta = JSON.parse(readFileSync(AGENT_META_FILE, 'utf8'));

  let totalReturned = 0;

  for (const rawLine of mainLines) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    totalReturned += graph.applyEntry({ kind: 'main' }, entry).length;
  }

  totalReturned += graph.registerAgent({
    agentId: 'deadbeef01',
    agentType: meta.agentType,
    description: meta.description,
    toolUseId: meta.toolUseId,
  }).length;

  for (const rawLine of agentLines) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    totalReturned += graph.applyEntry({ kind: 'agent', agentId: 'deadbeef01' }, entry).length;
  }

  const snap = graph.snapshot();
  assert.equal(snap.events.length, totalReturned);
  assert.equal(snap.sessionId, 'aaaa1111-2222-3333-4444-555566667777');
  assert.equal(snap.title, 'Fix the flaky login test');
});

test('assistant_text carries normalized usage when message.usage is present (u-0002)', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(MAIN_FILE).filter((l) => l.trim() !== '');

  const events = [];
  for (const rawLine of lines) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    events.push(...graph.applyEntry({ kind: 'main' }, entry));
  }

  const assistantText = events.find((e) => e.type === 'assistant_text');
  assert.ok(assistantText, 'the main fixture must yield one assistant_text event');
  assert.deepEqual(assistantText.usage, {
    input: 1000,
    output: 200,
    cacheRead: 300,
    cacheCreate: 40,
  });
});

test('the tool_use-only assistant line (u-0005) emits no assistant_text even though it carries usage -- documented undercount', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(MAIN_FILE).filter((l) => l.trim() !== '');

  const events = [];
  for (const rawLine of lines) {
    const entry = parseLine(rawLine);
    if (entry === null) continue;
    events.push(...graph.applyEntry({ kind: 'main' }, entry));
  }

  const assistantTexts = events.filter((e) => e.type === 'assistant_text');
  assert.equal(assistantTexts.length, 1, 'only u-0002 emits assistant_text; u-0005 usage (3000/450) is unobservable');

  const agentSpawnTrigger = events.find((e) => e.type === 'tool_start' && e.toolUseId === 'toolu_fixture_agent_1');
  assert.ok(agentSpawnTrigger, 'u-0005 still emits its tool_start for the Agent spawn');
});

test('assistant_text has no usage own-property when message.usage is absent (subagent fixture)', () => {
  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
  const lines = readLines(AGENT_FILE).filter((l) => l.trim() !== '');

  const events = [];
  for (const rawLine of lines) {
    const entry = parseLine(rawLine);
    assert.ok(entry !== null);
    events.push(...graph.applyEntry({ kind: 'agent', agentId: 'deadbeef01' }, entry));
  }

  const assistantText = events.find((e) => e.type === 'assistant_text');
  assert.ok(assistantText);
  assert.deepEqual(assistantText.usage, {
    input: 500,
    output: 50,
    cacheRead: 0,
    cacheCreate: 0,
  });
});

test('assistant_text has no usage own-property at all when message.usage is absent', () => {
  const graph = new SessionGraph('s');
  const entry = {
    parentUuid: null,
    isSidechain: false,
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'no usage here' }],
    },
    uuid: 'u-nousage',
    timestamp: '2026-07-01T10:00:00.000Z',
    sessionId: 's',
    cwd: '/home/user/demo',
    version: '2.1.180',
  };

  const events = graph.applyEntry({ kind: 'main' }, entry);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'assistant_text');
  assert.equal('usage' in events[0], false, 'usage must not be an own property when message.usage is absent');
});

test('malformed usage values normalize to 0', () => {
  const graph = new SessionGraph('s');
  const entry = {
    parentUuid: null,
    isSidechain: false,
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'garbage usage' }],
      usage: {
        input_tokens: 'garbage',
        output_tokens: null,
        cache_read_input_tokens: undefined,
        cache_creation_input_tokens: NaN,
      },
    },
    uuid: 'u-badusage',
    timestamp: '2026-07-01T10:00:00.000Z',
    sessionId: 's',
    cwd: '/home/user/demo',
    version: '2.1.180',
  };

  const events = graph.applyEntry({ kind: 'main' }, entry);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].usage, { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
});
