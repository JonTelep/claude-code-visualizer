// test/e2e-autostart.test.js
//
// Discovery-foundation coverage for the autostart work: proves the health
// endpoint identifies the running process. Later autostart prompts extend
// this file with the launcher itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp, rm, cp } from 'node:fs/promises';

import { startServer } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PROJECTS_DIR = path.join(__dirname, 'fixtures', 'sample-project');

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

test('e2e: GET /api/health identifies the running process', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-e2e-autostart-'));
  let handle;
  try {
    await cp(FIXTURE_PROJECTS_DIR, tmpDir, { recursive: true });

    handle = await startServer({ port: 0, projectsDir: tmpDir });

    const res = await get(handle.port, '/api/health');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      app: 'visualize-claude-code',
      pid: process.pid,
    });
  } finally {
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
