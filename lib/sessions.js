// lib/sessions.js
//
// Cheap, best-effort listing of Claude Code sessions under a projects dir.
// No dependency on lib/parser.js's SessionGraph: this only needs to peek at
// a bounded prefix of each transcript file for a title/cwd, not fully parse it.

import { readdir, stat, open } from 'node:fs/promises';
import path from 'node:path';

const TITLE_SCAN_BYTES = 256 * 1024; // 256 KiB
const LIVE_WINDOW_MS = 30 * 1000;

/**
 * Read at most `maxBytes` from the start of a file as utf8 text.
 * Never throws: returns '' on any error.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readPrefix(filePath, maxBytes) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Derive a best-effort cwd from a project directory slug, e.g.
 * "-home-user-demo" -> "/home/user/demo". Best-effort only: slugs are
 * lossy (dashes in real path segments collide with the separator).
 * @param {string} slug
 * @returns {string}
 */
function cwdFromSlug(slug) {
  if (!slug.startsWith('-')) return slug;
  return '/' + slug.slice(1).split('-').join('/');
}

/**
 * Extract {title, cwd} from the first TITLE_SCAN_BYTES of a transcript file.
 * @param {string} filePath
 * @param {string} sessionId
 * @param {string} slug
 * @returns {Promise<{title: string, cwd: string}>}
 */
async function extractTitleAndCwd(filePath, sessionId, slug) {
  const prefix = await readPrefix(filePath, TITLE_SCAN_BYTES);
  const lines = prefix.split('\n');

  let lastAiTitle = null;
  let firstPromptText = null;
  let firstCwd = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '') continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    if (firstCwd === null && typeof entry.cwd === 'string') {
      firstCwd = entry.cwd;
    }

    if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') {
      lastAiTitle = entry.aiTitle;
    }

    if (firstPromptText === null && entry.type === 'user') {
      const message = entry.message || {};
      const content = message.content;
      if (typeof content === 'string') {
        firstPromptText = content;
      } else if (Array.isArray(content)) {
        const hasToolResult = content.some((b) => b && b.type === 'tool_result');
        if (!hasToolResult) {
          const text = content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('');
          if (text !== '') firstPromptText = text;
        }
      }
    }
  }

  const title =
    lastAiTitle ??
    (firstPromptText !== null ? firstPromptText.slice(0, 80) : null) ??
    sessionId;
  const cwd = firstCwd ?? cwdFromSlug(slug);

  return { title, cwd };
}

/**
 * List every Claude Code session under `projectsDir`.
 * Never throws: a bad file is listed with fallback data rather than
 * aborting the whole scan.
 * @param {string} projectsDir
 * @returns {Promise<Array<object>>}
 */
export async function listSessions(projectsDir) {
  const sessions = [];

  let projectDirs;
  try {
    projectDirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const now = Date.now();

  for (const projectDirent of projectDirs) {
    if (!projectDirent.isDirectory()) continue;
    const projectSlug = projectDirent.name;
    const projectPath = path.join(projectsDir, projectSlug);

    let entries;
    try {
      entries = await readdir(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const sessionId = entry.name.slice(0, -'.jsonl'.length);
      const filePath = path.join(projectPath, entry.name);

      let mtimeMs = 0;
      let sizeBytes = 0;
      try {
        const st = await stat(filePath);
        mtimeMs = st.mtimeMs;
        sizeBytes = st.size;
      } catch {
        // File vanished or unreadable; still list it with fallback stats.
      }

      let title = sessionId;
      let cwd = cwdFromSlug(projectSlug);
      try {
        const extracted = await extractTitleAndCwd(filePath, sessionId, projectSlug);
        title = extracted.title;
        cwd = extracted.cwd;
      } catch {
        // Fall back to defaults above; listSessions must never throw.
      }

      sessions.push({
        projectSlug,
        sessionId,
        title,
        cwd,
        mtimeMs,
        sizeBytes,
        live: now - mtimeMs < LIVE_WINDOW_MS,
      });
    }
  }

  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sessions;
}
