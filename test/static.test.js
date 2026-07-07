import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { startServer } from '../server.js';
import { parseLine, SessionGraph } from '../lib/parser.js';
import { applyEvent, createModel, summarizeInput, getDetail, formatForDisplay } from '../public/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');
const REPO_ROOT = path.join(__dirname, '..');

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

test('static: GET / serves html referencing /app.js', async () => {
  const handle = await startServer({ port: 0, projectsDir: FIXTURE_PROJECTS_DIR });
  try {
    const res = await get(handle.port, '/');
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.match(res.body, /\/app\.js/);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
  }
});

test('static: GET /app.js and /app.css return 200 with correct content types', async () => {
  const handle = await startServer({ port: 0, projectsDir: FIXTURE_PROJECTS_DIR });
  try {
    const js = await get(handle.port, '/app.js');
    assert.equal(js.statusCode, 200);
    assert.match(js.headers['content-type'], /text\/javascript/);

    const css = await get(handle.port, '/app.css');
    assert.equal(css.statusCode, 200);
    assert.match(css.headers['content-type'], /text\/css/);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
  }
});

test('static: no external URLs in public/ (only comments may reference http(s))', () => {
  const files = ['index.html', 'app.js', 'app.css'].map((f) => path.join(REPO_ROOT, 'public', f));
  for (const file of files) {
    const contents = readFileSync(file, 'utf8');
    const lines = contents.split('\n');
    for (const line of lines) {
      if (/https?:\/\//.test(line)) {
        const isComment = /^\s*(\/\/|\/\*|\*|<!--)/.test(line) || /www\.w3\.org/.test(line);
        assert.ok(isComment, `unexpected external URL reference: ${line}`);
      }
    }
  }
});

test('syntax gate: node --check public/app.js passes', () => {
  const result = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, 'public', 'app.js')]);
  assert.equal(result.status, 0, result.stderr && result.stderr.toString());
});

// ---------------------------------------------------------------------
// Reducer, fed the exact fixture event sequence via SessionGraph + the
// on-disk agent meta, mirroring what the flagship e2e test asserts about
// the SSE stream shape.
// ---------------------------------------------------------------------

function loadFixtureEvents() {
  const root = path.join(FIXTURE_PROJECTS_DIR, '-home-user-demo');
  const mainFile = path.join(root, 'aaaa1111-2222-3333-4444-555566667777.jsonl');
  const agentFile = path.join(
    root,
    'aaaa1111-2222-3333-4444-555566667777',
    'subagents',
    'agent-deadbeef01.jsonl'
  );
  const agentMetaFile = path.join(
    root,
    'aaaa1111-2222-3333-4444-555566667777',
    'subagents',
    'agent-deadbeef01.meta.json'
  );

  const graph = new SessionGraph('aaaa1111-2222-3333-4444-555566667777');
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

test('reducer: fixture sequence yields two agents, error Bash chip, Skill summary, linked subagent', () => {
  const model = createModel();
  const events = loadFixtureEvents();
  for (const event of events) {
    applyEvent(model, event);
  }

  assert.equal(model.agents.size, 2, 'expected exactly two agents (main + deadbeef01)');
  assert.ok(model.agents.has('main'));
  assert.ok(model.agents.has('deadbeef01'));

  const main = model.agents.get('main');
  const bashItem = main.items.find((i) => i.kind === 'tool' && i.name === 'Bash');
  assert.ok(bashItem, 'expected a Bash tool item on main');
  assert.equal(bashItem.status, 'error');

  const skillItem = main.items.find((i) => i.kind === 'tool' && i.name === 'Skill');
  assert.ok(skillItem, 'expected a Skill tool item on main');
  assert.equal(summarizeInput(skillItem.name, skillItem.input), 'fable-prompts');

  const subagent = model.agents.get('deadbeef01');
  assert.equal(subagent.parentToolUseId, 'toolu_fixture_agent_1');
});

// ---------------------------------------------------------------------
// Input-summary rule table: one assertion per branch.
// ---------------------------------------------------------------------

test('summarizeInput: Bash -> input.command', () => {
  assert.equal(summarizeInput('Bash', { command: 'npm test -- login' }), 'npm test -- login');
});

test('summarizeInput: Read -> input.file_path (stands in for Read/Write/Edit)', () => {
  assert.equal(summarizeInput('Read', { file_path: '/home/user/demo/login.spec.js' }), '/home/user/demo/login.spec.js');
});

test('summarizeInput: Skill -> input.skill', () => {
  assert.equal(summarizeInput('Skill', { skill: 'fable-prompts', args: 'x' }), 'fable-prompts');
});

test('summarizeInput: Agent -> input.description', () => {
  assert.equal(
    summarizeInput('Agent', { description: 'Investigate login flakiness root cause', subagent_type: 'general-purpose' }),
    'Investigate login flakiness root cause'
  );
});

test('summarizeInput: unknown tool -> first 80 chars of JSON.stringify', () => {
  const longValue = 'x'.repeat(120);
  const input = { some: longValue };
  const json = JSON.stringify(input);
  assert.ok(json.length > 80, 'test input must stringify past 80 chars');
  const result = summarizeInput('SomeUnknownTool', input);
  assert.equal(result, json.slice(0, 80));
  assert.equal(result.length, 80);
});

// ---------------------------------------------------------------------
// getDetail: the pure detail-pane selection helper.
// ---------------------------------------------------------------------

test('getDetail: a tool key returns full untruncated input and result from the model', () => {
  const model = createModel();
  const bigCommand = 'echo '.repeat(1000);
  const bigResult = 'y'.repeat(50000);
  applyEvent(model, { type: 'tool_start', source: 'main', ts: 't1', toolUseId: 'tool-1', name: 'Bash', input: { command: bigCommand } });
  applyEvent(model, { type: 'tool_end', source: 'main', ts: 't2', toolUseId: 'tool-1', name: 'Bash', isError: false, result: bigResult });

  const detail = getDetail(model, 'tool-1');
  assert.equal(detail.kind, 'tool');
  assert.equal(detail.item.input.command, bigCommand);
  assert.equal(detail.item.result, bigResult);
  assert.equal(detail.item.status, 'ok');
});

test('getDetail: a running tool key signals the running state, not a thrown error or a faked result', () => {
  const model = createModel();
  applyEvent(model, { type: 'tool_start', source: 'main', ts: 't1', toolUseId: 'tool-running', name: 'Bash', input: { command: 'sleep 5' } });

  const detail = getDetail(model, 'tool-running');
  assert.equal(detail.kind, 'tool');
  assert.equal(detail.item.status, 'running');
  assert.equal(detail.item.result, null);
});

test('getDetail: an agentId key resolves the spawn prompt via the main-items-only join, with a decoy proving the scope', () => {
  const model = createModel();

  // Main spawns agent-A via a tool_use whose input.prompt is the real one.
  applyEvent(model, {
    type: 'tool_start',
    source: 'main',
    ts: 't1',
    toolUseId: 'toolu_parent_A',
    name: 'Agent',
    input: { description: 'do thing A', prompt: 'REAL PROMPT FOR AGENT A' },
  });
  applyEvent(model, { type: 'agent_spawn', source: 'main', agentId: 'agent-A', agentType: 'general-purpose', description: 'do thing A', parentToolUseId: 'toolu_parent_A' });

  // Decoy: a second subagent whose own items contain a tool item with the
  // *same* toolUseId as agent-A's parentToolUseId, but a different prompt.
  // If the join incorrectly searched all agents (not just main), it would
  // find this decoy and return the wrong prompt.
  applyEvent(model, { type: 'agent_spawn', source: 'main', agentId: 'agent-B', agentType: 'general-purpose', description: 'do thing B', parentToolUseId: 'toolu_parent_B' });
  applyEvent(model, {
    type: 'tool_start',
    source: 'agent-B',
    ts: 't2',
    toolUseId: 'toolu_parent_A', // colliding id, deliberately
    name: 'Bash',
    input: { command: 'irrelevant', prompt: 'DECOY PROMPT -- SHOULD NOT WIN' },
  });

  const detail = getDetail(model, 'agent-A');
  assert.equal(detail.kind, 'agent');
  assert.equal(detail.spawnPrompt, 'REAL PROMPT FOR AGENT A');
});

test('getDetail: agent with no matching parent tool item in main -> spawnPrompt null (pane shows "spawn prompt unavailable")', () => {
  const model = createModel();
  applyEvent(model, { type: 'agent_spawn', source: 'main', agentId: 'agent-orphan', agentType: 'general-purpose', description: 'orphan', parentToolUseId: 'toolu_missing' });

  const detail = getDetail(model, 'agent-orphan');
  assert.equal(detail.kind, 'agent');
  assert.equal(detail.spawnPrompt, null);
});

test('getDetail: a prompt uuid key returns its full untruncated text', () => {
  const model = createModel();
  const longText = 'p'.repeat(10000);
  applyEvent(model, { type: 'prompt', source: 'main', ts: 't1', uuid: 'uuid-prompt-1', text: longText });

  const detail = getDetail(model, 'uuid-prompt-1');
  assert.equal(detail.kind, 'prompt');
  assert.equal(detail.item.text, longText);
});

test('getDetail: an assistant_text uuid key returns its full untruncated text', () => {
  const model = createModel();
  const longText = 'a'.repeat(10000);
  applyEvent(model, { type: 'assistant_text', source: 'main', ts: 't1', uuid: 'uuid-assistant-1', text: longText });

  const detail = getDetail(model, 'uuid-assistant-1');
  assert.equal(detail.kind, 'assistant_text');
  assert.equal(detail.item.text, longText);
});

test('getDetail: an unknown key returns null rather than throwing', () => {
  const model = createModel();
  applyEvent(model, { type: 'prompt', source: 'main', ts: 't1', uuid: 'uuid-1', text: 'hi' });
  assert.equal(getDetail(model, 'nonexistent-key'), null);
  assert.equal(getDetail(model, null), null);
  assert.equal(getDetail(createModel(), 'anything'), null);
});

// ---------------------------------------------------------------------
// formatForDisplay: the pane's display-only truncation helper.
// ---------------------------------------------------------------------

test('formatForDisplay: truncates to 100,000 chars with a notice, while the model keeps all 200,000', () => {
  const model = createModel();
  const huge = 'z'.repeat(200000);
  applyEvent(model, { type: 'tool_start', source: 'main', ts: 't1', toolUseId: 'huge-tool', name: 'Bash', input: { command: 'x' } });
  applyEvent(model, { type: 'tool_end', source: 'main', ts: 't2', toolUseId: 'huge-tool', name: 'Bash', isError: false, result: huge });

  const detail = getDetail(model, 'huge-tool');
  assert.equal(detail.item.result.length, 200000, 'model must retain the full string');

  const displayed = formatForDisplay(detail.item.result);
  assert.ok(displayed.length < 200000, 'display output must be shorter than the raw string');
  assert.match(displayed, /^z+/);
  assert.match(displayed, /… truncated for display \(100000 of 200000 chars\)$/);
});

test('formatForDisplay: strings at or under the limit pass through unchanged', () => {
  const short = 'hello world';
  assert.equal(formatForDisplay(short), short);
});
