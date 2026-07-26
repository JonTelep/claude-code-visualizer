// lib/health.js
//
// Shared health-probe logic: dial a visualizer's /api/health endpoint and
// return its parsed body, or null on any failure. Never throws: rejected
// fetch, abort timeout, non-200, and non-JSON all resolve to null (house
// style — see readState, lib/state.js:41-58). The caller owns the identity
// decision (body.app === 'visualize-claude-code'); this module just fetches
// and parses.
//
// Imports nothing but the platform.

/**
 * Probe a visualizer server's health endpoint.
 * @param {number} port
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<object|null>} the parsed body on HTTP 200, else null.
 */
export async function probeHealth(port, { timeoutMs = 500 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) return null;
    return await res.json();
  } catch {
    return null;
  }
}
