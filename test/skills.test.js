// test/skills.test.js
//
// listSkills contract: directories with a SKILL.md count, everything else
// (dirs without one, loose files, a missing skills dir) is ignored, and
// results come back name-sorted. Plus the /api/skills route over HTTP.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';

import { listSkills } from '../lib/skills.js';
import { startServer } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');

async function makeSkillsDir() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-skills-'));
  await mkdir(path.join(tmp, 'verify'));
  await writeFile(path.join(tmp, 'verify', 'SKILL.md'), '# verify\n');
  await mkdir(path.join(tmp, 'dataviz'));
  await writeFile(path.join(tmp, 'dataviz', 'SKILL.md'), '# dataviz\n');
  // Directory without SKILL.md and a loose file: both ignored.
  await mkdir(path.join(tmp, 'not-a-skill'));
  await writeFile(path.join(tmp, 'README.md'), 'stray file\n');
  return tmp;
}

function get(port, requestPath) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      })
      .on('error', reject);
  });
}

test('skills: listSkills returns sorted SKILL.md-bearing directories only; missing dir yields []', async () => {
  const tmp = await makeSkillsDir();
  try {
    assert.deepEqual(await listSkills(tmp), ['dataviz', 'verify']);
    assert.deepEqual(await listSkills(path.join(tmp, 'does-not-exist')), []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('skills: GET /api/skills serves the skills dir as JSON; a missing dir serves []', async () => {
  const tmp = await makeSkillsDir();
  let handle;
  try {
    handle = await startServer({ port: 0, projectsDir: FIXTURE_PROJECTS_DIR, skillsDir: tmp });
    const res = await get(handle.port, '/api/skills');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), ['dataviz', 'verify']);
    await new Promise((resolve) => handle.server.close(resolve));

    handle = await startServer({
      port: 0,
      projectsDir: FIXTURE_PROJECTS_DIR,
      skillsDir: path.join(tmp, 'does-not-exist'),
    });
    const empty = await get(handle.port, '/api/skills');
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(JSON.parse(empty.body), []);
    await new Promise((resolve) => handle.server.close(resolve));
    handle = null;
  } finally {
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
