import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { startServer } from '../server.js';
import { parseLine, SessionGraph } from '../lib/parser.js';
import { applyEvent, createModel, summarizeInput } from '../public/app.js';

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
