// test/install-autostart.test.js
//
// Proves scripts/install-autostart.js is a surgical JSON editor: idempotent
// install/uninstall, preservation of everything it doesn't own, no-write on
// parse failure, and atomic writes (no .tmp residue). Every test passes
// --settings <tmpdir>/settings.json via execFile — the real ~/.claude is
// never touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..');
const INSTALLER = path.join(REPO_ROOT, 'scripts', 'install-autostart.js');
const ENSURE_SERVER_PATH = path.join(REPO_ROOT, 'scripts', 'ensure-server.js');

async function withTmpDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'visualize-claude-code-install-autostart-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runInstaller(args, opts = {}) {
  return execFileAsync(process.execPath, [INSTALLER, ...args], opts);
}

function ourCommandString() {
  return `node ${ENSURE_SERVER_PATH} >/dev/null 2>&1`;
}

test('install: fresh install into a missing file yields the documented structure', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');

    const { stdout } = await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    assert.match(stdout, new RegExp(settingsPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const raw = await readFile(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: ourCommandString(),
              },
            ],
          },
        ],
      },
    });
    assert.match(parsed.hooks.SessionStart[0].hooks[0].command, /^node \/.*scripts\/ensure-server\.js >\/dev\/null 2>&1$/);
    assert.ok(path.isAbsolute(REPO_ROOT));
    assert.ok(raw.endsWith('\n'));
  });
});

test('install: idempotence and preservation together across two runs', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const original = {
      model: 'opus',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pretooluse' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo unrelated-hook' }] }],
      },
    };
    await writeFile(settingsPath, JSON.stringify(original, null, 2));

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    const afterFirst = JSON.parse(await readFile(settingsPath, 'utf8'));
    const rawFirst = await readFile(settingsPath, 'utf8');

    // Pre-existing nodes survive deep-equal.
    assert.equal(afterFirst.model, 'opus');
    assert.deepEqual(afterFirst.hooks.PreToolUse, original.hooks.PreToolUse);
    assert.deepEqual(
      afterFirst.hooks.SessionStart.find((e) => e.hooks.some((h) => h.command === 'echo unrelated-hook')),
      original.hooks.SessionStart[0]
    );
    // Exactly one ensure-server hook object.
    const oursFirst = afterFirst.hooks.SessionStart.flatMap((e) => e.hooks).filter((h) =>
      h.command.includes('scripts/ensure-server.js')
    );
    assert.equal(oursFirst.length, 1);

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    const rawSecond = await readFile(settingsPath, 'utf8');
    const afterSecond = JSON.parse(rawSecond);

    assert.equal(afterSecond.model, 'opus');
    assert.deepEqual(afterSecond.hooks.PreToolUse, original.hooks.PreToolUse);
    assert.deepEqual(
      afterSecond.hooks.SessionStart.find((e) => e.hooks.some((h) => h.command === 'echo unrelated-hook')),
      original.hooks.SessionStart[0]
    );
    const oursSecond = afterSecond.hooks.SessionStart.flatMap((e) => e.hooks).filter((h) =>
      h.command.includes('scripts/ensure-server.js')
    );
    assert.equal(oursSecond.length, 1);

    // Run-1 and run-2 file contents are byte-identical.
    assert.equal(rawFirst, rawSecond);
  });
});

test('install: mixed-entry granularity replaces only the ours object, sibling survives, old path rewritten', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const siblingCommand = 'echo sibling-command';
    const oldOursCommand = 'node /old/checkout/scripts/ensure-server.js >/dev/null 2>&1';
    const original = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: oldOursCommand },
              { type: 'command', command: siblingCommand },
            ],
          },
        ],
      },
    };
    await writeFile(settingsPath, JSON.stringify(original, null, 2));

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    const after = JSON.parse(await readFile(settingsPath, 'utf8'));

    assert.equal(after.hooks.SessionStart.length, 1);
    const entryHooks = after.hooks.SessionStart[0].hooks;
    assert.equal(entryHooks.length, 2);

    // Sibling survives deep-equal.
    assert.ok(
      entryHooks.some((h) => h.type === 'command' && h.command === siblingCommand),
      'sibling command survives untouched'
    );

    // Old-path ours command is rewritten to this repo's path, not duplicated.
    const oursHooks = entryHooks.filter((h) => h.command.includes('scripts/ensure-server.js'));
    assert.equal(oursHooks.length, 1, 'exactly one ours object, old one replaced not appended');
    assert.equal(oursHooks[0].command, ourCommandString());
    assert.notEqual(oursHooks[0].command, oldOursCommand);
  });
});

test('install: malformed JSON exits 1, stderr non-empty, file untouched', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const malformed = '{oops';
    await writeFile(settingsPath, malformed);

    await assert.rejects(async () => {
      await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    });

    let stderrText = '';
    try {
      await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    } catch (err) {
      assert.equal(err.code, 1);
      assert.ok(err.stderr.length > 0, 'stderr non-empty');
      stderrText = err.stderr;
    }
    assert.ok(stderrText.length > 0);

    const rawAfter = await readFile(settingsPath, 'utf8');
    assert.equal(rawAfter, malformed, 'file byte-identical to before');

    // No .tmp residue either.
    assert.ok(!fs.existsSync(`${settingsPath}.tmp`));
  });
});

test('uninstall: removes only ours, preserves siblings/other entries/other events, prunes empties, idempotent', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const siblingCommand = 'echo sibling-command';
    const unrelatedEntry = { hooks: [{ type: 'command', command: 'echo unrelated-entry' }] };
    const original = {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pretooluse' }] }],
        SessionStart: [
          unrelatedEntry,
          {
            hooks: [
              { type: 'command', command: siblingCommand },
              { type: 'command', command: ourCommandString() },
            ],
          },
        ],
      },
    };
    await writeFile(settingsPath, JSON.stringify(original, null, 2));

    const { stdout: out1 } = await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir, '--uninstall']);
    assert.ok(!/nothing to uninstall/.test(out1));

    const after = JSON.parse(await readFile(settingsPath, 'utf8'));

    // PreToolUse survives deep-equal.
    assert.deepEqual(after.hooks.PreToolUse, original.hooks.PreToolUse);

    // Unrelated SessionStart entry survives deep-equal.
    assert.deepEqual(
      after.hooks.SessionStart.find((e) => e.hooks.some((h) => h.command === 'echo unrelated-entry')),
      unrelatedEntry
    );

    // Sibling command in our entry's hooks array survives.
    const mixedEntry = after.hooks.SessionStart.find((e) => e.hooks.some((h) => h.command === siblingCommand));
    assert.ok(mixedEntry, 'entry containing sibling command still present');
    assert.equal(mixedEntry.hooks.length, 1, 'ours object removed, sibling remains alone');

    // No ours object remains anywhere.
    const remainingOurs = after.hooks.SessionStart.flatMap((e) => e.hooks).filter((h) =>
      h.command.includes('scripts/ensure-server.js')
    );
    assert.equal(remainingOurs.length, 0);

    // Second uninstall: idempotent, exits 0, "nothing to uninstall".
    const { stdout: out2 } = await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir, '--uninstall']);
    assert.match(out2, /nothing to uninstall/);
  });
});

test('uninstall: prunes SessionStart and hooks entirely when only ours existed', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const original = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: ourCommandString() }] }],
      },
    };
    await writeFile(settingsPath, JSON.stringify(original, null, 2));

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir, '--uninstall']);
    const after = JSON.parse(await readFile(settingsPath, 'utf8'));

    assert.deepEqual(after, {});
  });
});

test('uninstall: missing settings file prints "nothing to uninstall" and exits 0', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const { stdout } = await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir, '--uninstall']);
    assert.match(stdout, /nothing to uninstall/);
    assert.ok(!fs.existsSync(settingsPath));
  });
});

test('atomicity residue: after install, no .tmp file remains beside the settings file', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    assert.ok(fs.existsSync(settingsPath));
    assert.ok(!fs.existsSync(`${settingsPath}.tmp`));
  });
});

test('skill install: renders SKILL.md with no __REPO_DIR__ remaining and a working absolute path', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);

    const skillPath = path.join(skillsDir, 'visualize', 'SKILL.md');
    assert.ok(fs.existsSync(skillPath));
    const rendered = await readFile(skillPath, 'utf8');
    assert.ok(!rendered.includes('__REPO_DIR__'), 'no template placeholder remains');

    const match = rendered.match(/node (\/\S+scripts\/ensure-server\.js)/);
    assert.ok(match, 'rendered command line with absolute ensure-server.js path found');
    const extractedEnsurePath = match[1];
    assert.ok(path.isAbsolute(extractedEnsurePath));
    assert.ok(fs.existsSync(extractedEnsurePath));
    const repoDirFromCommand = path.dirname(path.dirname(extractedEnsurePath));
    assert.ok(fs.existsSync(path.join(repoDirFromCommand, 'scripts', 'ensure-server.js')));

    assert.ok(rendered.includes('--cwd "$PWD"'), 'rendered command passes --cwd "$PWD"');
    assert.ok(rendered.includes('scripts/ensure-server.js'), 'ours-detection/uninstall marker string survives');
  });
});

test('skill install: idempotent — installing twice yields a byte-identical SKILL.md', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    const first = await readFile(path.join(skillsDir, 'visualize', 'SKILL.md'), 'utf8');

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    const second = await readFile(path.join(skillsDir, 'visualize', 'SKILL.md'), 'utf8');

    assert.equal(first, second);
  });
});

test('skill uninstall: removes the skill directory when it is ours', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir]);
    assert.ok(fs.existsSync(path.join(skillsDir, 'visualize', 'SKILL.md')));

    await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir, '--uninstall']);
    assert.ok(!fs.existsSync(path.join(skillsDir, 'visualize')));
  });
});

test('skill uninstall: leaves an impostor skill dir in place and warns on stderr when the marker is absent', async () => {
  await withTmpDir(async (dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const skillsDir = path.join(dir, 'skills');
    const impostorDir = path.join(skillsDir, 'visualize');
    await fs.promises.mkdir(impostorDir, { recursive: true });
    const impostorPath = path.join(impostorDir, 'SKILL.md');
    await writeFile(impostorPath, '---\nname: visualize\ndescription: not ours\n---\n\nsome unrelated content\n');

    const { stderr } = await runInstaller(['--settings', settingsPath, '--skills-dir', skillsDir, '--uninstall']);

    assert.ok(fs.existsSync(impostorPath), 'impostor SKILL.md left in place');
    assert.ok(stderr.length > 0, 'warning printed to stderr');
  });
});
