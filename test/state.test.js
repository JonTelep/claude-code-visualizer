import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { stateFilePath, writeState, readState } from '../lib/state.js';

async function withTmpStateFile(fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-state-'));
  const filePath = path.join(tmpDir, 'nested', 'visualize-claude-code.state.json');
  const prev = process.env.VISUALIZER_STATE_FILE;
  process.env.VISUALIZER_STATE_FILE = filePath;
  try {
    await fn(filePath, tmpDir);
  } finally {
    if (prev === undefined) delete process.env.VISUALIZER_STATE_FILE;
    else process.env.VISUALIZER_STATE_FILE = prev;
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test('stateFilePath: reflects VISUALIZER_STATE_FILE at call time', async () => {
  await withTmpStateFile(async (filePath) => {
    assert.equal(stateFilePath(), filePath);
  });
});

test('readState: returns null when the file is missing', async () => {
  await withTmpStateFile(async () => {
    assert.equal(readState(), null);
  });
});

test('readState: returns null on malformed JSON', async () => {
  await withTmpStateFile(async (filePath) => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '{not valid json');
    assert.equal(readState(), null);
  });
});

test('readState: returns null when port is a string (even with a numeric pid)', async () => {
  await withTmpStateFile(async (filePath) => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify({ port: '4000', pid: 12345, startedAt: new Date().toISOString() }));
    assert.equal(readState(), null);
  });
});

test('readState: returns null when pid is a string (even with a numeric port)', async () => {
  await withTmpStateFile(async (filePath) => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify({ port: 4000, pid: '12345', startedAt: new Date().toISOString() }));
    assert.equal(readState(), null);
  });
});

test('readState: returns null when pid is missing (even with a numeric port)', async () => {
  await withTmpStateFile(async (filePath) => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify({ port: 4000, startedAt: new Date().toISOString() }));
    assert.equal(readState(), null);
  });
});

test('writeState -> readState round-trips {port, pid} and adds a parseable startedAt; creates the parent dir', async () => {
  await withTmpStateFile(async (filePath) => {
    assert.equal(existsSync(path.dirname(filePath)), false, 'parent dir must not pre-exist for this test to prove anything');

    writeState({ port: 4123, pid: 99999 });

    assert.equal(existsSync(path.dirname(filePath)), true, 'writeState must mkdir the parent recursively');

    const state = readState();
    assert.ok(state, 'expected a valid state object');
    assert.equal(state.port, 4123);
    assert.equal(state.pid, 99999);
    assert.equal(Number.isNaN(Date.parse(state.startedAt)), false, 'startedAt must be a parseable date string');
  });
});

test('writeState: leaves no .tmp file behind (atomicity residue check)', async () => {
  await withTmpStateFile(async (filePath) => {
    writeState({ port: 4123, pid: 99999 });
    assert.equal(existsSync(`${filePath}.tmp`), false, 'no .tmp file should remain after writeState');
    assert.equal(existsSync(filePath), true);
  });
});
