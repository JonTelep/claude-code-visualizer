// lib/skills.js
//
// Discover installed skills: each direct subdirectory of the skills dir
// that contains a SKILL.md file is one skill, named after its directory.

import path from 'node:path';
import { promises as fsp } from 'node:fs';

/**
 * List available skill names under `skillsDir`, sorted ascending. A missing
 * or unreadable skills dir yields [] -- never throws. Directories without a
 * SKILL.md (and loose files) are ignored.
 * @param {string} skillsDir
 * @returns {Promise<string[]>}
 */
export async function listSkills(skillsDir) {
  let entries;
  try {
    entries = await fsp.readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const st = await fsp.stat(path.join(skillsDir, entry.name, 'SKILL.md'));
      if (st.isFile()) names.push(entry.name);
    } catch {
      // No SKILL.md -> not a skill.
    }
  }
  names.sort();
  return names;
}
