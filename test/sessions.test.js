import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';

import { listSessions } from '../lib/sessions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');

test('listSessions finds exactly the one main session in the fixture, not the subagent transcript', async () => {
  const sessions = await listSessions(FIXTURE_PROJECTS_DIR);

  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.sessionId, 'aaaa1111-2222-3333-4444-555566667777');
  assert.equal(session.projectSlug, '-home-user-demo');
  assert.equal(session.title, 'Fix the flaky login test');
  assert.equal(session.cwd, '/home/user/demo');
  assert.equal(typeof session.mtimeMs, 'number');
  assert.equal(typeof session.sizeBytes, 'number');
  assert.equal(typeof session.live, 'boolean');

  const ids = sessions.map((s) => s.sessionId);
  assert.ok(!ids.includes('agent-deadbeef01'));
});

test('an empty projectsDir returns [] without throwing', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-empty-'));
  try {
    const sessions = await listSessions(tmp);
    assert.deepEqual(sessions, []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('a nonexistent projectsDir returns [] without throwing', async () => {
  const sessions = await listSessions(path.join(os.tmpdir(), 'visualize-claude-code-does-not-exist-xyz'));
  assert.deepEqual(sessions, []);
});
