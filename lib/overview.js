// lib/overview.js
//
// Server-side aggregator for the Phase 2 overview stream: watches the whole
// projects directory and, over a single logical connection, emits (a)
// periodic full session-list snapshots and (b) every normalized event from
// every session that was live when first observed, each wrapped with its
// session identity. Follows the structural idioms of lib/tailer.js: polling
// (never fs.watch), setTimeout-chained ticks, a `stopped` flag, and the same
// "a single bad poll must never kill the aggregator" contract.

import { listSessions } from './sessions.js';
import { createSessionTailer } from './tailer.js';

const SESSIONS_POLL_INTERVAL_MS = 2000;

/**
 * Create an aggregator that polls `listSessions(projectsDir)` every
 * SESSIONS_POLL_INTERVAL_MS, emitting a sessions_snapshot on every poll and
 * lazily starting one createSessionTailer per session observed live, whose
 * events are wrapped as {type:'session_event', slug, sessionId, event} and
 * forwarded to `onEvent`. Once started, a tailer runs until stop() -- it is
 * never stopped or re-created when a session goes non-live (re-creating it
 * would replay from byte 0 and duplicate every event already emitted).
 * @param {{projectsDir: string, onEvent: (event: object) => void}} opts
 * @returns {{start: () => void, stop: () => void}}
 */
export function createOverviewAggregator({ projectsDir, onEvent }) {
  /** @type {Map<string, {start: () => void, stop: () => void}>} */
  const tailers = new Map();

  let timer = null;
  let stopped = false;

  function ensureTailer(session) {
    const key = `${session.projectSlug}/${session.sessionId}`;
    if (tailers.has(key)) return;

    const tailer = createSessionTailer({
      projectsDir,
      slug: session.projectSlug,
      sessionId: session.sessionId,
      onEvent(event) {
        onEvent({
          type: 'session_event',
          slug: session.projectSlug,
          sessionId: session.sessionId,
          event,
        });
      },
    });
    tailers.set(key, tailer);
    tailer.start();
  }

  async function pollOnce() {
    const sessions = await listSessions(projectsDir);
    onEvent({ type: 'sessions_snapshot', sessions });
    for (const session of sessions) {
      if (session.live) ensureTailer(session);
    }
  }

  function scheduleNext() {
    if (stopped) return;
    timer = setTimeout(tick, SESSIONS_POLL_INTERVAL_MS);
  }

  async function tick() {
    if (stopped) return;
    try {
      await pollOnce();
    } catch {
      // A single bad poll must never kill the aggregator.
    }
    scheduleNext();
  }

  function start() {
    // Fires immediately: the first tick's sessions_snapshot and the live
    // sessions' replays begin on connect, mirroring lib/tailer.js's start().
    tick();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const tailer of tailers.values()) tailer.stop();
  }

  return { start, stop };
}
