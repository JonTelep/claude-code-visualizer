#!/usr/bin/env node
// scripts/install-autostart.js
//
// Opt-in installer: registers (or removes) a SessionStart hook in the
// user-scope ~/.claude/settings.json that runs scripts/ensure-server.js at
// every session start. A surgical JSON editor — the user's settings file is
// precious cargo, so this script never touches anything it doesn't own.
//
// Ownership identity is PATH-SHAPE-BASED BY DESIGN: any SessionStart hook
// command string containing "scripts/ensure-server.js" is considered ours,
// even if it points at a different checkout. The model is "one autostart
// install per user, owned by whichever checkout ran the installer last" —
// re-running this script from a different (or moved) checkout rewrites the
// command to the new absolute path rather than creating a duplicate entry.
//
// CLI contract: --settings <path> (default ~/.claude/settings.json),
// --skills-dir <path> (default ~/.claude/skills), --uninstall. Sync fs, zero
// dependencies: only node:fs, node:path, node:os, node:url.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..');
const ENSURE_SERVER_PATH = path.join(REPO_ROOT, 'scripts', 'ensure-server.js');
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, 'skills', 'visualize', 'SKILL.md');
const SKILL_MARKER = 'scripts/ensure-server.js';

/**
 * Parse argv into { settingsPath, skillsDir, uninstall }.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  let skillsDir = path.join(os.homedir(), '.claude', 'skills');
  let uninstall = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--settings') {
      i += 1;
      settingsPath = argv[i];
    } else if (arg === '--skills-dir') {
      i += 1;
      skillsDir = argv[i];
    } else if (arg === '--uninstall') {
      uninstall = true;
    }
  }
  return { settingsPath, skillsDir, uninstall };
}

/**
 * Single source of truth for "is this hook command ours" — path-shape-based:
 * any command string mentioning scripts/ensure-server.js, regardless of which
 * checkout it points at.
 * @param {string} command
 * @returns {boolean}
 */
function isOursCommand(command) {
  return typeof command === 'string' && command.includes('scripts/ensure-server.js');
}

function ourHookCommand() {
  return `node ${ENSURE_SERVER_PATH} >/dev/null 2>&1`;
}

/**
 * Write a JSON-serializable object to `filePath` atomically: write to a
 * `.tmp` sibling then rename over the real path, so a concurrent reader (or a
 * crash mid-write) never observes a half-written file. Same pattern as
 * lib/state.js.
 * @param {string} filePath
 * @param {object} obj
 */
function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify(obj, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, payload);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Read and parse the settings file. Returns null if the file doesn't exist.
 * Throws (with a message meant for stderr) if the file exists but isn't
 * valid JSON — callers must not write anything in that case.
 * @param {string} filePath
 * @returns {object|null}
 */
function readSettings(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(raw);
}

/**
 * Install semantics: find the inner {type, command} hook object matching
 * isOursCommand anywhere under hooks.SessionStart[*].hooks, and replace it in
 * place (path update, not a duplicate). If none exists, append a new
 * SessionStart entry, creating hooks/SessionStart keys as needed. Everything
 * else in the object is left untouched.
 * @param {object} settings
 * @returns {object} the mutated settings object (mutated in place, also
 *   returned for convenience)
 */
function applyInstall(settings) {
  if (typeof settings.hooks !== 'object' || settings.hooks === null || Array.isArray(settings.hooks)) {
    settings.hooks = {};
  }
  if (!Array.isArray(settings.hooks.SessionStart)) {
    settings.hooks.SessionStart = [];
  }

  const command = ourHookCommand();
  let replaced = false;
  for (const entry of settings.hooks.SessionStart) {
    if (!entry || !Array.isArray(entry.hooks)) continue;
    for (let i = 0; i < entry.hooks.length; i += 1) {
      const inner = entry.hooks[i];
      if (inner && isOursCommand(inner.command)) {
        entry.hooks[i] = { type: 'command', command };
        replaced = true;
        break;
      }
    }
    if (replaced) break;
  }

  if (!replaced) {
    settings.hooks.SessionStart.push({ hooks: [{ type: 'command', command }] });
  }

  return settings;
}

/**
 * Uninstall semantics: remove every SessionStart hook command matching
 * isOursCommand; drop entries whose inner hooks array becomes empty; drop
 * SessionStart if it becomes empty; drop hooks if it becomes empty.
 * @param {object} settings
 * @returns {boolean} whether anything was actually removed
 */
function applyUninstall(settings) {
  if (
    typeof settings.hooks !== 'object' ||
    settings.hooks === null ||
    Array.isArray(settings.hooks) ||
    !Array.isArray(settings.hooks.SessionStart)
  ) {
    return false;
  }

  let removedAny = false;
  const nextSessionStart = [];
  for (const entry of settings.hooks.SessionStart) {
    if (!entry || !Array.isArray(entry.hooks)) {
      nextSessionStart.push(entry);
      continue;
    }
    const nextHooks = entry.hooks.filter((inner) => {
      const ours = inner && isOursCommand(inner.command);
      if (ours) removedAny = true;
      return !ours;
    });
    if (nextHooks.length === 0) continue; // drop the whole entry
    nextSessionStart.push({ ...entry, hooks: nextHooks });
  }

  if (!removedAny) return false;

  if (nextSessionStart.length === 0) {
    delete settings.hooks.SessionStart;
  } else {
    settings.hooks.SessionStart = nextSessionStart;
  }

  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }

  return true;
}

/**
 * Render the repo-root skill template into `<skillsDir>/visualize/SKILL.md`,
 * replacing every `__REPO_DIR__` occurrence with the absolute repo root
 * (mkdir -p as needed).
 * @param {string} skillsDir
 */
function installSkill(skillsDir) {
  const template = fs.readFileSync(SKILL_TEMPLATE_PATH, 'utf8');
  const rendered = template.split('__REPO_DIR__').join(REPO_ROOT);
  const destDir = path.join(skillsDir, 'visualize');
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, 'SKILL.md'), rendered);
}

/**
 * Remove `<skillsDir>/visualize/` recursively, but only if its SKILL.md
 * contains the marker string `scripts/ensure-server.js` — never delete a
 * user's unrelated skill that happens to share the name. If the marker is
 * absent (or the skill dir/file doesn't exist), leave it in place; warn on
 * stderr when a non-ours SKILL.md was found.
 * @param {string} skillsDir
 */
function uninstallSkill(skillsDir) {
  const destDir = path.join(skillsDir, 'visualize');
  const skillFile = path.join(destDir, 'SKILL.md');
  let contents;
  try {
    contents = fs.readFileSync(skillFile, 'utf8');
  } catch {
    return; // nothing there to remove
  }
  if (!contents.includes(SKILL_MARKER)) {
    process.stderr.write(
      `install-autostart: ${skillFile} does not look like ours (missing "${SKILL_MARKER}"); leaving it in place\n`
    );
    return;
  }
  fs.rmSync(destDir, { recursive: true, force: true });
}

function main() {
  const { settingsPath, skillsDir, uninstall } = parseArgs(process.argv.slice(2));

  let settings;
  try {
    settings = readSettings(settingsPath);
  } catch (err) {
    process.stderr.write(`install-autostart: failed to parse ${settingsPath}: ${err.message}\n`);
    return 1;
  }

  if (uninstall) {
    uninstallSkill(skillsDir);
    if (settings === null) {
      process.stdout.write('nothing to uninstall\n');
      return 0;
    }
    const removed = applyUninstall(settings);
    if (!removed) {
      process.stdout.write('nothing to uninstall\n');
      return 0;
    }
    writeJsonAtomic(settingsPath, settings);
    process.stdout.write(`removed autostart hook from ${settingsPath}\n`);
    return 0;
  }

  const next = applyInstall(settings === null ? {} : settings);
  writeJsonAtomic(settingsPath, next);
  installSkill(skillsDir);
  process.stdout.write(`installed autostart hook in ${settingsPath}\n`);
  return 0;
}

process.exit(main());
