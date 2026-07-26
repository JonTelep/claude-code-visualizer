// public/app.js
//
// Frontend for visualize-claude-code: a session picker plus a live flow
// chart of the normalized SSE event stream. Zero dependencies, no external
// resources. This module's top-level body never touches document/window --
// all DOM wiring happens inside main(), called by index.html once the page
// loads. That keeps the pure parts (model reducer, input-summary rule,
// view-mount functions) importable and testable under plain Node.

// ---------------------------------------------------------------------
// Pure: input summary rule
// ---------------------------------------------------------------------

/**
 * Summarize a tool's `input` object into a one-line string for its chip,
 * per the fixed rule table (Bash/command, Read|Write|Edit/file_path,
 * Skill/skill, Agent/description, else: first 80 chars of JSON.stringify).
 * @param {string} name
 * @param {*} input
 * @returns {string}
 */
export function summarizeInput(name, input) {
  const safeInput = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'Bash':
      return typeof safeInput.command === 'string' ? safeInput.command : '';
    case 'Read':
    case 'Write':
    case 'Edit':
      return typeof safeInput.file_path === 'string' ? safeInput.file_path : '';
    case 'Skill':
      return typeof safeInput.skill === 'string' ? safeInput.skill : '';
    case 'Agent':
      return typeof safeInput.description === 'string' ? safeInput.description : '';
    default: {
      let json;
      try {
        json = JSON.stringify(input);
      } catch {
        json = '';
      }
      if (typeof json !== 'string') json = '';
      return json.length > 80 ? json.slice(0, 80) : json;
    }
  }
}

// ---------------------------------------------------------------------
// Pure: model reducer
// ---------------------------------------------------------------------

/**
 * Create a fresh session view model.
 * @returns {{title:string|null, agents: Map<string, object>}}
 */
export function createModel() {
  return {
    title: null,
    agents: new Map(),
  };
}

function ensureAgent(model, source) {
  let agent = model.agents.get(source);
  if (!agent) {
    agent = {
      agentId: source === 'main' ? 'main' : source,
      agentType: source === 'main' ? null : null,
      description: source === 'main' ? null : null,
      parentToolUseId: null,
      items: [],
      // Earliest/latest event timestamps seen for this agent (ISO strings),
      // used to compute how long the agent has been running.
      firstTs: null,
      lastTs: null,
      // Count of tool chips still in 'running' status.
      runningTools: 0,
      // toolUseId -> item, for O(1) tool_end joins.
      _toolIndex: new Map(),
    };
    model.agents.set(source, agent);
  }
  return agent;
}

function noteTs(agent, ts) {
  if (typeof ts !== 'string' || ts === '') return;
  if (agent.firstTs === null || ts < agent.firstTs) agent.firstTs = ts;
  if (agent.lastTs === null || ts > agent.lastTs) agent.lastTs = ts;
}

/**
 * Apply one normalized SSE event to the model, mutating it in place, and
 * return a small change descriptor describing what a view layer should
 * patch. Returning a descriptor (rather than forcing callers to diff the
 * whole model) is what lets the DOM layer append/patch a single node per
 * event instead of re-rendering the board.
 * @param {object} model
 * @param {object} event
 * @returns {object|null} change descriptor, or null if nothing changed
 */
export function applyEvent(model, event) {
  if (!event || typeof event !== 'object') return null;

  switch (event.type) {
    case 'session_title': {
      model.title = event.title;
      return { kind: 'title', title: event.title };
    }

    case 'prompt': {
      const agent = ensureAgent(model, event.source);
      noteTs(agent, event.ts);
      const item = { kind: 'prompt', uuid: event.uuid, text: event.text };
      agent.items.push(item);
      return { kind: 'item', source: event.source, item };
    }

    case 'assistant_text': {
      const agent = ensureAgent(model, event.source);
      noteTs(agent, event.ts);
      const item = { kind: 'assistant_text', uuid: event.uuid, text: event.text };
      agent.items.push(item);
      return { kind: 'item', source: event.source, item };
    }

    case 'tool_start': {
      const agent = ensureAgent(model, event.source);
      noteTs(agent, event.ts);
      agent.runningTools += 1;
      const item = {
        kind: 'tool',
        toolUseId: event.toolUseId,
        name: event.name,
        input: event.input,
        status: 'running',
        result: null,
        ts: event.ts,
      };
      agent.items.push(item);
      agent._toolIndex.set(event.toolUseId, item);
      return { kind: 'item', source: event.source, item };
    }

    case 'tool_end': {
      const agent = ensureAgent(model, event.source);
      noteTs(agent, event.ts);
      const existing = agent._toolIndex.get(event.toolUseId);
      if (existing) {
        if (existing.status === 'running') agent.runningTools -= 1;
        existing.status = event.isError ? 'error' : 'ok';
        existing.result = event.result;
        if (existing.name == null && event.name != null) existing.name = event.name;
        return { kind: 'patch', source: event.source, item: existing };
      }
      // No matching tool_start (possible during replay races) -- append a
      // standalone completed chip rather than dropping the event.
      const item = {
        kind: 'tool',
        toolUseId: event.toolUseId,
        name: event.name,
        input: undefined,
        status: event.isError ? 'error' : 'ok',
        result: event.result,
        ts: event.ts,
      };
      agent.items.push(item);
      agent._toolIndex.set(event.toolUseId, item);
      return { kind: 'item', source: event.source, item };
    }

    case 'agent_spawn': {
      const agent = ensureAgent(model, event.agentId);
      agent.agentId = event.agentId;
      agent.agentType = event.agentType;
      agent.description = event.description;
      agent.parentToolUseId = event.parentToolUseId;
      return { kind: 'spawn', source: event.agentId };
    }

    default:
      return null;
  }
}

// ---------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------

/**
 * A running tool chip older than this is considered stuck -- almost always
 * a permission prompt or a hung command waiting on the user.
 */
export const ATTENTION_AFTER_MS = 120_000;

/**
 * Does this session model need the user's attention right now? True when
 * any agent has a `status: 'running'` item whose `ts` is more than
 * `ATTENTION_AFTER_MS` in the past. Deliberately does not consider
 * liveness -- session models (`createModel()`) carry no `live` field; that
 * lives on the overview's snapshot objects, so callers must gate this on
 * `session.live` themselves (only the live grid renders a badge, never
 * history entries).
 * @param {object} sessionModel a per-session model (see createModel)
 * @param {number} nowMs
 * @returns {boolean}
 */
export function needsAttention(sessionModel, nowMs) {
  if (!sessionModel || !(sessionModel.agents instanceof Map)) return false;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  for (const agent of sessionModel.agents.values()) {
    for (const item of agent.items) {
      if (item.kind !== 'tool' || item.status !== 'running') continue;
      const ts = Date.parse(item.ts);
      if (Number.isFinite(ts) && now - ts > ATTENTION_AFTER_MS) return true;
    }
  }
  return false;
}

/**
 * Hand-rolled relative time ("2m ago"), no date library.
 * @param {number} mtimeMs
 * @param {number} nowMs
 * @returns {string}
 */
export function relativeTime(mtimeMs, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const diffMs = Math.max(0, now - mtimeMs);
  const sec = Math.floor(diffMs / 1000);
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

/**
 * Format a millisecond span as a compact duration: "42s", "3m 12s",
 * "2h 05m", "1d 3h".
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${String(sec % 60).padStart(2, '0')}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${String(min % 60).padStart(2, '0')}m`;
  const day = Math.floor(hr / 24);
  return `${day}d ${hr % 24}h`;
}

/**
 * Elapsed running time for an agent, in milliseconds. While the agent has
 * tools still running the clock ticks against `nowMs`; once everything has
 * completed it freezes at lastTs - firstTs. Returns null when the agent has
 * no timestamped events yet.
 * @param {object} agent
 * @param {number} nowMs
 * @returns {number|null}
 */
export function agentElapsedMs(agent, nowMs) {
  if (!agent || agent.firstTs == null) return null;
  const start = Date.parse(agent.firstTs);
  if (!Number.isFinite(start)) return null;
  if (agent.runningTools > 0) {
    return Math.max(0, (typeof nowMs === 'number' ? nowMs : Date.now()) - start);
  }
  const end = agent.lastTs == null ? start : Date.parse(agent.lastTs);
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

/**
 * Human-readable byte size.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * Compact token-count formatting: 0-999 as-is, thousands as "12.3k",
 * millions as "4.2M" -- one decimal place, trailing ".0" stripped.
 * @param {number} n
 * @returns {string}
 */
export function formatTokens(n) {
  const value = Number.isFinite(n) && n > 0 ? n : 0;
  if (value < 1000) return String(value);
  const format = (v, suffix) => {
    const rounded = (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '');
    return `${rounded}${suffix}`;
  };
  if (value < 1_000_000) return format(value / 1000, 'k');
  return format(value / 1_000_000, 'M');
}

/**
 * Parse `#/` or `#/s/<slug>/<sessionId>` into a route descriptor.
 * @param {string} hash
 * @returns {{name:'picker'}|{name:'session', slug:string, sessionId:string}}
 */
export function parseHash(hash) {
  const value = typeof hash === 'string' ? hash : '';
  const trimmed = value.startsWith('#') ? value.slice(1) : value;
  const parts = trimmed.split('/').filter((p) => p !== '');
  if (parts.length >= 3 && parts[0] === 's') {
    return { name: 'session', slug: decodeURIComponent(parts[1]), sessionId: decodeURIComponent(parts[2]) };
  }
  return { name: 'picker' };
}

/**
 * Build the `#/s/<slug>/<sessionId>` hash for a session.
 * @param {string} slug
 * @param {string} sessionId
 * @returns {string}
 */
export function sessionHash(slug, sessionId) {
  return `#/s/${encodeURIComponent(slug)}/${encodeURIComponent(sessionId)}`;
}

// ---------------------------------------------------------------------
// Pure: detail-pane selection helpers
// ---------------------------------------------------------------------

/**
 * Look up an item (or agent) by its stable key, per the key scheme:
 * a tool chip's key is its toolUseId, an agent header's key is its
 * agentId, and a prompt/assistant_text item's key is its uuid. Pure --
 * takes only the model and a key, returns a plain descriptor or null.
 * Never throws on an unknown key.
 * @param {object} model
 * @param {string} key
 * @returns {null|{kind:'tool', item:object, source:string}|{kind:'agent', agent:object, spawnPrompt:string|null}|{kind:'prompt'|'assistant_text', item:object}}
 */
export function getDetail(model, key) {
  if (model == null || key == null) return null;

  // Tool chip: toolUseId is unique across the whole session, so scan every
  // agent's O(1) tool index rather than requiring the caller to know which
  // column a chip lives in.
  for (const agent of model.agents.values()) {
    const toolItem = agent._toolIndex.get(key);
    if (toolItem) {
      return { kind: 'tool', item: toolItem, source: agent.agentId };
    }
  }

  // Agent header: model.agents is keyed by source, which equals agentId
  // for every agent (including 'main').
  if (model.agents.has(key)) {
    const agent = model.agents.get(key);
    return { kind: 'agent', agent, spawnPrompt: resolveSpawnPrompt(model, agent) };
  }

  // Prompt / assistant_text entries, addressed by uuid.
  for (const agent of model.agents.values()) {
    for (const item of agent.items) {
      if ((item.kind === 'prompt' || item.kind === 'assistant_text') && item.uuid === key) {
        return { kind: item.kind, item };
      }
    }
  }

  return null;
}

/**
 * Resolve an agent's spawn prompt: the `input.prompt` of the parent Agent
 * tool chip. `agent_spawn.source` is always `'main'` in the frozen event
 * vocabulary, so the spawning chip can only ever live in main's items --
 * deliberately searching only there (not every agent's items) so a subagent
 * that happens to reuse the same toolUseId internally cannot mask a join
 * bug.
 * @param {object} model
 * @param {object} agent
 * @returns {string|null}
 */
function resolveSpawnPrompt(model, agent) {
  if (!agent || !agent.parentToolUseId) return null;
  const main = model.agents.get('main');
  if (!main) return null;
  const toolItem = main._toolIndex.get(agent.parentToolUseId);
  if (!toolItem || !toolItem.input || typeof toolItem.input.prompt !== 'string') return null;
  return toolItem.input.prompt;
}

const DISPLAY_TRUNCATE_LIMIT = 100000;

/**
 * Format a raw transcript string for display in the detail pane: renders
 * at most the first 100,000 characters and appends a plain-text truncation
 * notice. Pure formatting only -- the model itself always keeps the full
 * string; this is strictly a display decision.
 * @param {string} str
 * @returns {string}
 */
export function formatForDisplay(str) {
  if (typeof str !== 'string') return '';
  if (str.length <= DISPLAY_TRUNCATE_LIMIT) return str;
  const shown = str.slice(0, DISPLAY_TRUNCATE_LIMIT);
  return `${shown}\n… truncated for display (${DISPLAY_TRUNCATE_LIMIT} of ${str.length} chars)`;
}

/**
 * Pretty-print a tool `input` object for the pane's Input section, never
 * throwing on cyclic/unserializable values.
 * @param {*} value
 * @returns {string}
 */
function safeStringifyPretty(value) {
  try {
    const json = JSON.stringify(value, null, 2);
    return typeof json === 'string' ? json : String(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------
// Pure: overview model reducer + selectors
// ---------------------------------------------------------------------

/**
 * Create a fresh overview-dashboard model.
 * @returns {{sessions: Array<object>, sessionModels: Map<string, object>, lastTool: Map<string, object>, skillCounts: Map<string, number>, availableSkills: string[], filterText: string}}
 */
export function createOverviewModel() {
  return {
    sessions: [],
    sessionModels: new Map(),
    lastTool: new Map(),
    skillCounts: new Map(),
    // Installed-skill names from GET /api/skills, loaded once per overview
    // mount; merged into the sidebar as zero-count rows until used.
    availableSkills: [],
    // Per-session token totals, keyed like sessionModels/lastTool. Only
    // accumulated from assistant_text events that carry a `usage` block;
    // sessions with no such events simply never gain an entry.
    tokens: new Map(),
    // Client-side picker filter text (title/slug/cwd substring match, case
    // insensitive). Never persisted across mounts -- a fresh overview
    // always starts unfiltered.
    filterText: '',
  };
}

/**
 * Pure predicate: does `session` match `filterText`? Empty filter matches
 * everything. Otherwise the lowercased filter must be a substring of the
 * session's title, projectSlug, or cwd (each lowercased; missing
 * title/cwd treated as ''). Session objects come from the
 * `sessions_snapshot` wire shape (lib/sessions.js), not a session sub-model.
 * @param {{title?: string, projectSlug?: string, cwd?: string}} session
 * @param {string} filterText
 * @returns {boolean}
 */
export function sessionMatchesFilter(session, filterText) {
  if (!filterText) return true;
  const query = String(filterText).toLowerCase();
  const title = String(session?.title ?? '').toLowerCase();
  const slug = String(session?.projectSlug ?? '').toLowerCase();
  const cwd = String(session?.cwd ?? '').toLowerCase();
  return title.includes(query) || slug.includes(query) || cwd.includes(query);
}

/**
 * Apply one message from the `/api/overview` SSE stream to the overview
 * model, mutating it in place. `sessions_snapshot` replaces the session
 * list wholesale; `session_event` delegates its inner event to the
 * existing Phase 1 `applyEvent` reducer against a per-session sub-model,
 * keyed by `${slug}/${sessionId}` (note the wire's `slug` vs.
 * `listSessions`'s `projectSlug` -- callers joining against
 * `model.sessions` must build the same key from
 * `${session.projectSlug}/${session.sessionId}`).
 * @param {object} model
 * @param {object} ev
 * @returns {object|null} change descriptor, or null if nothing changed
 */
export function applyOverviewEvent(model, ev) {
  if (!ev || typeof ev !== 'object') return null;

  if (ev.type === 'sessions_snapshot') {
    model.sessions = Array.isArray(ev.sessions) ? ev.sessions : [];
    return { kind: 'snapshot' };
  }

  if (ev.type === 'session_event') {
    const key = `${ev.slug}/${ev.sessionId}`;
    let sessionModel = model.sessionModels.get(key);
    if (!sessionModel) {
      sessionModel = createModel();
      model.sessionModels.set(key, sessionModel);
    }

    const change = applyEvent(sessionModel, ev.event);

    if (ev.event && ev.event.type === 'tool_start' && change && change.item) {
      model.lastTool.set(key, change.item);
      if (ev.event.name === 'Skill') {
        const skill =
          typeof ev.event.input?.skill === 'string' && ev.event.input.skill !== ''
            ? ev.event.input.skill
            : '(unknown)';
        model.skillCounts.set(skill, (model.skillCounts.get(skill) || 0) + 1);
      }
    }

    if (ev.event && ev.event.type === 'assistant_text' && ev.event.usage) {
      const usage = ev.event.usage;
      const totals = model.tokens.get(key) || { input: 0, output: 0 };
      totals.input += Number.isFinite(usage.input) ? usage.input : 0;
      totals.output += Number.isFinite(usage.output) ? usage.output : 0;
      model.tokens.set(key, totals);
    }

    return { kind: 'update', key };
  }

  return null;
}

/**
 * Count sessions currently marked live in the latest snapshot.
 * @param {object} model
 * @returns {number}
 */
export function liveSessionCount(model) {
  if (!Array.isArray(model.sessions)) return 0;
  return model.sessions.filter((s) => s && s.live === true).length;
}

/**
 * Count running subagents across every live session: tool items named
 * 'Agent' or 'Task' with status 'running' in that session's main agent.
 * Dead sessions (per the latest snapshot) never count, even if a stale
 * per-session model still shows a running spawn -- the session is no
 * longer being tailed, so that state can never update again.
 * @param {object} model
 * @returns {number}
 */
export function runningAgentCount(model) {
  if (!Array.isArray(model.sessions)) return 0;
  let count = 0;
  for (const session of model.sessions) {
    if (!session || session.live !== true) continue;
    const key = `${session.projectSlug}/${session.sessionId}`;
    const sessionModel = model.sessionModels.get(key);
    if (!sessionModel) continue;
    const main = sessionModel.agents.get('main');
    if (!main) continue;
    for (const item of main.items) {
      if (item.kind === 'tool' && (item.name === 'Agent' || item.name === 'Task') && item.status === 'running') {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Does any live session currently have a tool still running? Used to
 * decide whether the overview's coalesced 1s render timer should treat a
 * tick as dirty even without a new event -- a running tool's age (and
 * therefore its `needsAttention` verdict) changes purely with the clock.
 * @param {object} model
 * @returns {boolean}
 */
function hasLiveRunningTools(model) {
  if (!Array.isArray(model.sessions)) return false;
  for (const session of model.sessions) {
    if (!session || session.live !== true) continue;
    const key = `${session.projectSlug}/${session.sessionId}`;
    const sessionModel = model.sessionModels.get(key);
    if (!sessionModel) continue;
    for (const agent of sessionModel.agents.values()) {
      if (agent.runningTools > 0) return true;
    }
  }
  return false;
}

/**
 * Sum input+output token totals across live sessions only (per the latest
 * snapshot). Dead sessions carry no token data -- the overview only tails
 * live sessions, so a dead session's per-session model, if any survives in
 * memory, is stale and must not be counted.
 * @param {object} model
 * @returns {{input: number, output: number}}
 */
export function totalTokens(model) {
  const totals = { input: 0, output: 0 };
  if (!Array.isArray(model.sessions)) return totals;
  for (const session of model.sessions) {
    if (!session || session.live !== true) continue;
    const key = `${session.projectSlug}/${session.sessionId}`;
    const sessionTotals = model.tokens.get(key);
    if (!sessionTotals) continue;
    totals.input += sessionTotals.input;
    totals.output += sessionTotals.output;
  }
  return totals;
}

/**
 * Skill usage counts as [name, count] pairs, sorted count-descending then
 * name-ascending for deterministic sidebar order. Installed-but-unused
 * skills (model.availableSkills) are merged in at count 0, so the sidebar
 * shows everything available, not just what has run.
 * @param {object} model
 * @returns {Array<[string, number]>}
 */
export function skillCountsSorted(model) {
  const counts = new Map(model.skillCounts);
  if (Array.isArray(model.availableSkills)) {
    for (const name of model.availableSkills) {
      if (typeof name === 'string' && name !== '' && !counts.has(name)) counts.set(name, 0);
    }
  }
  const pairs = Array.from(counts.entries());
  pairs.sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    return 0;
  });
  return pairs;
}

/**
 * Compute the tree of currently-running subagents for one session model.
 * A subagent is "running" when its spawning tool chip (parentToolUseId,
 * looked up across every agent's tool index) still has status 'running'.
 * Children hang off whichever agent owns that spawning chip, so a
 * sub-subagent nests under the subagent that called it, not under main.
 * Returns a forest rooted at main's direct children:
 * [{source, agentType, description, children: [...]}].
 * @param {object|null|undefined} sessionModel a Phase 1 session model
 * @returns {Array<object>}
 */
export function runningSubagentTree(sessionModel) {
  if (!sessionModel || !sessionModel.agents) return [];

  // toolUseId -> owning agent source, across all agents.
  const chipOwner = new Map();
  for (const [source, agent] of sessionModel.agents) {
    for (const toolUseId of agent._toolIndex.keys()) chipOwner.set(toolUseId, source);
  }

  // caller source -> [running subagent sources], in agent-map insertion order.
  const childrenOf = new Map();
  for (const [source, agent] of sessionModel.agents) {
    if (source === 'main' || !agent.parentToolUseId) continue;
    const owner = chipOwner.get(agent.parentToolUseId);
    if (owner == null) continue;
    const chip = sessionModel.agents.get(owner)._toolIndex.get(agent.parentToolUseId);
    if (!chip || chip.status !== 'running') continue;
    let list = childrenOf.get(owner);
    if (!list) {
      list = [];
      childrenOf.set(owner, list);
    }
    list.push(source);
  }

  const visited = new Set();
  function build(source) {
    const nodes = [];
    for (const child of childrenOf.get(source) || []) {
      if (visited.has(child)) continue;
      visited.add(child);
      const agent = sessionModel.agents.get(child);
      nodes.push({
        source: child,
        agentType: (agent && agent.agentType) || 'agent',
        description: (agent && agent.description) || '',
        children: build(child),
      });
    }
    return nodes;
  }
  return build('main');
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function sameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Human date-group label for a timestamp, relative to `nowMs`: 'Today',
 * 'Yesterday', 'Jul 14' (same year), or 'Jul 14, 2025' (other years).
 * Local time, hand-rolled, no date library.
 * @param {number} mtimeMs
 * @param {number} nowMs
 * @returns {string}
 */
export function dateGroupLabel(mtimeMs, nowMs) {
  const d = new Date(mtimeMs);
  const now = new Date(nowMs);
  if (sameLocalDay(d, now)) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(d, yesterday)) return 'Yesterday';
  const base = `${MONTH_NAMES[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base}, ${d.getFullYear()}`;
}

/**
 * Group sessions into date buckets for the history list: sorted newest
 * first, then bucketed by local calendar day. Returns
 * [{label, sessions:[...]}] with groups in newest-day-first order.
 * @param {Array<object>} sessions
 * @param {number} nowMs
 * @returns {Array<{label: string, sessions: Array<object>}>}
 */
export function groupSessionsByDate(sessions, nowMs) {
  const sorted = (Array.isArray(sessions) ? sessions.slice() : []).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  const groups = [];
  let current = null;
  for (const session of sorted) {
    const d = new Date(session.mtimeMs || 0);
    const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (!current || current.dayKey !== dayKey) {
      current = { dayKey, label: dateGroupLabel(session.mtimeMs || 0, nowMs), sessions: [] };
      groups.push(current);
    }
    current.sessions.push(session);
  }
  return groups.map(({ label, sessions: grouped }) => ({ label, sessions: grouped }));
}

// ---------------------------------------------------------------------
// Pure: glow theming -- deterministic color assignment + persistence
// ---------------------------------------------------------------------

/**
 * Standard 32-bit FNV-1a hash over a string's UTF-16 code units.
 * @param {string} str
 * @returns {number} unsigned 32-bit hash
 */
export function fnv1a32(str) {
  const s = String(str);
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Resolve the palette index (0-7) for a given agent type or skill name.
 * An integer 0-7 override wins; otherwise the index is a deterministic
 * hash of `${kind}:${name}` so the same name always lands on the same
 * color across views/reloads absent an override.
 * @param {'agent'|'skill'} kind
 * @param {string} name
 * @param {{agent?: object, skill?: object}} [overrides]
 * @returns {number} 0-7
 */
export function glowIndex(kind, name, overrides) {
  const override = overrides && overrides[kind] ? overrides[kind][name] : undefined;
  if (Number.isInteger(override) && override >= 0 && override <= 7) return override;
  return fnv1a32(`${kind}:${name}`) % 8;
}

const GLOW_STORAGE_KEY = 'vcc.glowOverrides';

function emptyGlowOverrides() {
  return { agent: {}, skill: {} };
}

/**
 * Load persisted glow color overrides. Never throws: missing key,
 * unparsable JSON, a wrong-shaped value, or a throwing storage (localStorage
 * can throw in private browsing modes) all fall back to the empty shape.
 * @param {{getItem: (key:string) => string|null}|null|undefined} storage
 * @returns {{agent: object, skill: object}}
 */
export function loadGlowOverrides(storage) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return emptyGlowOverrides();
    const raw = storage.getItem(GLOW_STORAGE_KEY);
    if (typeof raw !== 'string') return emptyGlowOverrides();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyGlowOverrides();
    const agent = parsed.agent && typeof parsed.agent === 'object' ? parsed.agent : {};
    const skill = parsed.skill && typeof parsed.skill === 'object' ? parsed.skill : {};
    return { agent, skill };
  } catch {
    return emptyGlowOverrides();
  }
}

/**
 * Persist glow color overrides. Never throws.
 * @param {{setItem: (key:string, value:string) => void}|null|undefined} storage
 * @param {{agent: object, skill: object}} overrides
 */
export function saveGlowOverrides(storage, overrides) {
  try {
    if (!storage || typeof storage.setItem !== 'function') return;
    storage.setItem(GLOW_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // localStorage can throw (e.g. private browsing, quota) -- never propagate.
  }
}

const NOTIFY_STORAGE_KEY = 'vcc.notify';

/**
 * Load the opt-in browser-notification flag. Never throws: missing key,
 * a throwing storage (localStorage can throw in private browsing modes),
 * or a storage without `getItem` all read as disabled.
 * @param {{getItem: (key:string) => string|null}|null|undefined} storage
 * @returns {boolean}
 */
export function loadNotifyEnabled(storage) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return false;
    return storage.getItem(NOTIFY_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Persist the opt-in browser-notification flag: `'1'` under
 * `vcc.notify` when enabled, key removed when disabled. Never throws.
 * @param {{setItem: (key:string, value:string) => void, removeItem: (key:string) => void}|null|undefined} storage
 * @param {boolean} enabled
 */
export function saveNotifyEnabled(storage, enabled) {
  try {
    if (!storage) return;
    if (enabled) {
      if (typeof storage.setItem === 'function') storage.setItem(NOTIFY_STORAGE_KEY, '1');
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(NOTIFY_STORAGE_KEY);
    }
  } catch {
    // localStorage can throw (e.g. private browsing, quota) -- never propagate.
  }
}

// ---------------------------------------------------------------------
// DOM layer -- everything below touches document/window, but only ever
// from inside functions, never at module-evaluation time.
// ---------------------------------------------------------------------

const TOOL_ACCENTS = {
  Skill: { prefix: '⚡ ', className: 'chip-skill' },
  Agent: { prefix: '⇢ ', className: 'chip-agent' },
};

function clearChildren(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function el(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function text(str) {
  return document.createTextNode(str == null ? '' : String(str));
}

// ---------------- Glow theming: DOM wiring ----------------
//
// `applyGlow` strips any existing `glow-N` class from a node (by parsing
// `className`, never `classList` -- the stub's classList has no iteration
// API) and adds the current one, registering the node under `kind:name` so
// `cycleGlow` can update every node sharing that key in one pass. Note the
// strip predicate matches exactly `glow-0`..`glow-7`, not any `glow-`
// prefix: a couple of nodes (the cycle button's swatch) permanently carry
// the chrome classes `glow-dot`/`glow-swatch`, which also start with
// "glow-" -- a naive prefix strip would erase those every time the color
// is reapplied.

function stripGlowClasses(className) {
  return (className || '')
    .split(/\s+/)
    .filter((c) => c && !/^glow-[0-7]$/.test(c));
}

function applyGlow(registry, node, kind, name, overrides) {
  const idx = glowIndex(kind, name, overrides);
  const classes = stripGlowClasses(node.className);
  classes.push(`glow-${idx}`);
  node.className = classes.join(' ');
  const key = `${kind}:${name}`;
  let set = registry.get(key);
  if (!set) {
    set = new Set();
    registry.set(key, set);
  }
  set.add(node);
  return idx;
}

function cycleGlow(glowCtx, kind, name) {
  const { overrides, storage, registry } = glowCtx;
  const current = glowIndex(kind, name, overrides);
  const next = (current + 1) % 8;
  if (!overrides[kind] || typeof overrides[kind] !== 'object') overrides[kind] = {};
  overrides[kind][name] = next;
  saveGlowOverrides(storage, overrides);
  const set = registry.get(`${kind}:${name}`);
  if (set) {
    for (const node of set) applyGlow(registry, node, kind, name, overrides);
  }
}

/**
 * Build the small round cycle-color control: a `<button class="glow-dot">`
 * holding a `<span class="glow-swatch">` that carries the current
 * `glow-N` class (its background comes from a compound CSS rule,
 * `.glow-swatch.glow-N`). Caller wires the click handler and calls
 * `applyGlow` on the returned `swatch` (registered under the same key as
 * whatever else glows for that name, so cycling updates both together).
 * @returns {{dot: Node, swatch: Node}}
 */
function buildGlowControl() {
  const dot = document.createElement('button');
  dot.type = 'button';
  dot.className = 'glow-dot';
  dot.setAttribute('aria-label', 'Change color');
  const swatch = el('span', 'glow-swatch');
  dot.appendChild(swatch);
  return { dot, swatch };
}

function glowStorageOf() {
  return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
}

function buildStatTile(value, label) {
  const tile = el('div', 'stat-tile');
  const number = el('div', 'stat-tile-number');
  number.appendChild(text(String(value)));
  const labelEl = el('div', 'stat-tile-label');
  labelEl.appendChild(text(label));
  tile.appendChild(number);
  tile.appendChild(labelEl);
  return tile;
}

function buildSubagentList(nodes, nested) {
  const wrap = el('div', `card-subagent-list${nested ? ' card-subagent-children' : ''}`);
  for (const node of nodes) {
    const row = el('div', 'card-subagent');
    const dot = el('span', 'agent-dot agent-dot-running');
    row.appendChild(dot);
    const typeEl = el('span', 'card-subagent-type');
    typeEl.appendChild(text(node.agentType));
    row.appendChild(typeEl);
    if (node.description) {
      const descEl = el('span', 'card-subagent-desc');
      descEl.appendChild(text(node.description));
      row.appendChild(descEl);
    }
    wrap.appendChild(row);
    if (node.children.length > 0) {
      wrap.appendChild(buildSubagentList(node.children, true));
    }
  }
  return wrap;
}

function buildSessionCard(session, model, onSelect, nowMs, attention) {
  const card = el('div', `session-card${attention ? ' needs-attention' : ''}`);
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');

  const titleLine = el('div', 'card-title');
  titleLine.appendChild(text(session.title));
  if (session.live) {
    const badge = el('span', 'live-badge');
    badge.appendChild(text('LIVE'));
    titleLine.appendChild(badge);
  }
  if (attention) {
    const attentionBadge = el('span', 'attention-badge');
    attentionBadge.appendChild(text('NEEDS INPUT'));
    titleLine.appendChild(attentionBadge);
  }
  card.appendChild(titleLine);

  const cwdLine = el('div', 'card-cwd');
  cwdLine.appendChild(text(session.cwd));
  card.appendChild(cwdLine);

  const metaLine = el('div', 'card-meta');
  metaLine.appendChild(text(`${relativeTime(session.mtimeMs, nowMs)} · ${formatBytes(session.sizeBytes)}`));
  card.appendChild(metaLine);

  if (session.live) {
    const key = `${session.projectSlug}/${session.sessionId}`;
    const sessionModel = model.sessionModels.get(key);
    if (sessionModel) {
      let subagentCount = 0;
      let toolsRunning = 0;
      for (const [source, agent] of sessionModel.agents) {
        if (source !== 'main') subagentCount += 1;
        toolsRunning += agent.runningTools;
      }
      const countsLine = el('div', 'card-counts');
      countsLine.appendChild(text(`${subagentCount} subagents · ${toolsRunning} tools running`));
      card.appendChild(countsLine);

      const sessionTokens = model.tokens.get(key);
      const tokenSum = sessionTokens ? sessionTokens.input + sessionTokens.output : 0;
      if (tokenSum > 0) {
        const tokensLine = el('div', 'card-tokens');
        tokensLine.appendChild(text(`${formatTokens(tokenSum)} tokens`));
        card.appendChild(tokensLine);
      }

      const lastTool = model.lastTool.get(key);
      if (lastTool) {
        const activity = el('div', 'card-activity');
        const dotWrap = el('span', `chip status-${lastTool.status}`);
        dotWrap.appendChild(el('span', 'chip-dot'));
        activity.appendChild(dotWrap);

        const nameSpan = el('span', 'card-activity-name');
        nameSpan.appendChild(text(lastTool.name == null ? '(unknown tool)' : lastTool.name));
        activity.appendChild(nameSpan);

        const summarySpan = el('span', 'card-activity-summary');
        summarySpan.appendChild(text(summarizeInput(lastTool.name, lastTool.input)));
        activity.appendChild(summarySpan);

        card.appendChild(activity);
      }

      // Running subagents nest directly under whoever called them.
      const subagents = runningSubagentTree(sessionModel);
      if (subagents.length > 0) {
        card.appendChild(buildSubagentList(subagents, false));
      }
    }
  }

  const activate = () => onSelect(session.projectSlug, session.sessionId);
  card.addEventListener('click', activate);
  card.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      activate();
    }
  });

  return card;
}

function buildHistoryEntry(session, onSelect, nowMs) {
  const entry = el('div', 'history-entry');
  entry.setAttribute('role', 'button');
  entry.setAttribute('tabindex', '0');

  const titleEl = el('div', 'history-entry-title');
  titleEl.appendChild(text(session.title));
  entry.appendChild(titleEl);

  const metaEl = el('div', 'history-entry-meta');
  metaEl.appendChild(text(`${relativeTime(session.mtimeMs, nowMs)} · ${session.cwd}`));
  entry.appendChild(metaEl);

  const activate = () => onSelect(session.projectSlug, session.sessionId);
  entry.addEventListener('click', activate);
  entry.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      activate();
    }
  });

  return entry;
}

function buildHistoryPanel(sessions, onSelect, nowMs, filterActive) {
  const panel = el('div', 'overview-history');
  const heading = el('h2', 'overview-sidebar-heading');
  heading.appendChild(text('History'));
  panel.appendChild(heading);

  if (sessions.length === 0) {
    const empty = el('p', 'picker-empty');
    empty.appendChild(text(filterActive ? 'No sessions match.' : 'No history.'));
    panel.appendChild(empty);
    return panel;
  }

  for (const group of groupSessionsByDate(sessions, nowMs)) {
    const groupEl = el('div', 'history-group');
    const label = el('div', 'history-group-label');
    label.appendChild(text(group.label));
    groupEl.appendChild(label);
    for (const session of group.sessions) {
      groupEl.appendChild(buildHistoryEntry(session, onSelect, nowMs));
    }
    panel.appendChild(groupEl);
  }
  return panel;
}

/**
 * Fire a one-off "needs input" notification for a false->true attention
 * transition. Guarded end to end: no-ops unless the user opted in
 * (`notify.enabled`, backed by the `vcc.notify` localStorage key) AND the
 * `Notification` API exists AND permission is already `'granted'` -- so
 * Node tests and browsers without the API never throw, and nothing ever
 * fires without both the opt-in and the permission grant.
 * @param {{enabled: boolean}} notify
 * @param {{title?: string, projectSlug: string, sessionId: string}} session
 */
function maybeNotify(notify, session) {
  if (!notify || !notify.enabled) return;
  if (typeof Notification === 'undefined') return;
  if (Notification.permission !== 'granted') return;
  const body = session && session.title ? session.title : `${session.projectSlug}/${session.sessionId}`;
  try {
    new Notification('Claude Code needs input', { body });
  } catch {
    // Never let a notification failure break rendering.
  }
}

/**
 * Build the opt-in "🔔" notification toggle for the overview topbar.
 * Off -> on: requests permission; only persists (and enables) on
 * `'granted'`. On -> off: clears the flag immediately, no permission
 * dance needed. `onChange` is called after either transition so the
 * caller (renderOverview) can rebuild with the new state reflected.
 * @param {{enabled: boolean, storage: object|null}} notify
 * @param {() => void} onChange
 * @returns {Node}
 */
function buildNotifyToggle(notify, onChange) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `notify-toggle${notify.enabled ? ' notify-toggle-on' : ''}`;
  btn.setAttribute('aria-label', 'Toggle browser notifications for sessions that need input');
  btn.appendChild(text('🔔'));
  btn.addEventListener('click', () => {
    if (notify.enabled) {
      notify.enabled = false;
      saveNotifyEnabled(notify.storage, false);
      onChange();
      return;
    }
    if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return;
    Notification.requestPermission().then((permission) => {
      if (permission === 'granted') {
        notify.enabled = true;
        saveNotifyEnabled(notify.storage, true);
        onChange();
      }
    });
  });
  return btn;
}

/**
 * Render the overview dashboard into `container`: a top bar with two stat
 * tiles, a left date-grouped history list of non-live sessions, a grid of
 * live-session cards, and a skill-usage sidebar. A full
 * rebuild each call, like the Phase 1 picker it replaces. Every
 * session/event-derived string goes through textContent; static chrome
 * may use literal strings.
 * @param {HTMLElement} container
 * @param {object} model an overview model (see createOverviewModel)
 * @param {(slug:string, sessionId:string) => void} onSelect
 * @param {{overrides: object, storage: object|null}} [glowState] held by the
 *   caller across repeated renders so overrides survive this view's full
 *   rebuild-per-call pattern; defaults to a fresh load from
 *   `window.localStorage` when omitted (e.g. direct test calls).
 * @param {{enabled: boolean, storage: object|null, lastAttention: Map<string, boolean>}} [notifyState]
 *   held by the caller across repeated renders, exactly like `glowState`:
 *   created once per mount (in `showOverview`) so the per-session
 *   last-known attention state and the notify-enabled flag survive this
 *   view's full rebuild-per-call pattern. A module-level object would
 *   leak across remounts and could suppress or double-fire notifications;
 *   defaults to a fresh, disabled, memory-only state when omitted (e.g.
 *   direct test calls that don't care about notifications).
 * @param {() => void} [onFilterInput] called after the filter box's
 *   `'input'` handler writes `model.filterText`, so the caller (showOverview)
 *   can mark the overview dirty and let the existing coalesced-render timer
 *   pick up the change, exactly like the SSE `onmessage` path. Defaults to a
 *   no-op for direct test/render calls that don't drive the live timer.
 */
export function renderOverview(container, model, onSelect, glowState, notifyState, onFilterInput) {
  // Full rebuild each call -- capture whether the filter box was focused
  // beforehand so we can restore it after the DOM is torn down and rebuilt.
  // The dom-stub has no `document.activeElement`, so this reads `undefined`
  // there and the whole focus dance silently no-ops.
  const prevFilterInput =
    typeof container.querySelector === 'function' ? container.querySelector('.overview-filter') : null;
  const filterWasFocused =
    prevFilterInput != null &&
    typeof document !== 'undefined' &&
    typeof document.activeElement !== 'undefined' &&
    document.activeElement === prevFilterInput;

  clearChildren(container);
  const nowMs = Date.now();
  const glowOverrides = glowState && glowState.overrides ? glowState.overrides : loadGlowOverrides(glowStorageOf());
  const glowStorage = glowState && 'storage' in glowState ? glowState.storage : glowStorageOf();
  const glowCtx = { overrides: glowOverrides, storage: glowStorage, registry: new Map() };
  const notify = notifyState || { enabled: false, storage: null, lastAttention: new Map() };
  if (!(notify.lastAttention instanceof Map)) notify.lastAttention = new Map();

  const body = el('div', 'overview-body');

  const sessions = Array.isArray(model.sessions) ? model.sessions : [];
  const liveSessions = sessions.filter((s) => s && s.live === true);
  const historySessions = sessions.filter((s) => s && s.live !== true);

  // Client-side filter: title/slug/cwd substring match, case insensitive.
  // Applied to the live grid and the history panel only -- the stat tiles
  // above describe reality, not the filtered view, so they stay unfiltered.
  const filterText = typeof model.filterText === 'string' ? model.filterText : '';
  const filteredHistorySessions = historySessions.filter((s) => sessionMatchesFilter(s, filterText));

  // Far left, edge-docked: everything not live, as a compact date-grouped
  // history list.
  body.appendChild(
    buildHistoryPanel(
      filteredHistorySessions,
      onSelect,
      nowMs,
      filterText !== '' && historySessions.length > 0,
    ),
  );

  // Center column: heading + stat tiles on top, then live-session cards.
  const mainCol = el('div', 'overview-main');

  const topbar = el('div', 'overview-topbar');
  const heading = el('h1', 'picker-heading');
  heading.appendChild(text('Sessions'));
  topbar.appendChild(heading);
  topbar.appendChild(buildStatTile(liveSessionCount(model), 'live sessions'));
  topbar.appendChild(buildStatTile(runningAgentCount(model), 'subagents running'));
  const tokens = totalTokens(model);
  topbar.appendChild(buildStatTile(formatTokens(tokens.input + tokens.output), 'TOKENS (LIVE)'));

  const markFilterDirty = typeof onFilterInput === 'function' ? onFilterInput : () => {};
  const filterInput = document.createElement('input');
  filterInput.type = 'text';
  filterInput.className = 'overview-filter';
  filterInput.setAttribute('placeholder', 'filter sessions…');
  filterInput.value = filterText;
  filterInput.addEventListener('input', () => {
    model.filterText = filterInput.value;
    markFilterDirty();
  });
  topbar.appendChild(filterInput);
  if (filterWasFocused && typeof filterInput.focus === 'function') {
    filterInput.focus();
  }

  topbar.appendChild(
    buildNotifyToggle(notify, () =>
      renderOverview(container, model, onSelect, glowState, notify, onFilterInput),
    ),
  );
  mainCol.appendChild(topbar);

  const grid = el('div', 'overview-grid');
  if (liveSessions.length === 0) {
    const empty = el('p', 'picker-empty');
    empty.appendChild(text('No live sessions.'));
    grid.appendChild(empty);
  } else {
    let matched = 0;
    for (const session of liveSessions) {
      const key = `${session.projectSlug}/${session.sessionId}`;
      const sessionModel = model.sessionModels.get(key);
      const attention = sessionModel ? needsAttention(sessionModel, nowMs) : false;

      const wasAttention = notify.lastAttention.get(key) === true;
      if (attention && !wasAttention) {
        maybeNotify(notify, session);
      }
      notify.lastAttention.set(key, attention);

      if (!sessionMatchesFilter(session, filterText)) continue;
      matched += 1;
      grid.appendChild(buildSessionCard(session, model, onSelect, nowMs, attention));
    }
    if (matched === 0) {
      const empty = el('p', 'picker-empty');
      empty.appendChild(text('No sessions match.'));
      grid.appendChild(empty);
    }
  }
  mainCol.appendChild(grid);
  body.appendChild(mainCol);

  const sidebar = el('div', 'overview-sidebar');
  const sidebarHeading = el('h2', 'overview-sidebar-heading');
  sidebarHeading.appendChild(text('Skills'));
  sidebar.appendChild(sidebarHeading);

  const skills = skillCountsSorted(model);
  if (skills.length === 0) {
    const empty = el('p', 'picker-empty');
    empty.appendChild(text('No skills.'));
    sidebar.appendChild(empty);
  } else {
    for (const [name, count] of skills) {
      const row = el('div', `skill-row${count === 0 ? ' skill-row-unused' : ''}`);
      const { dot: glowDotEl, swatch: glowSwatchEl } = buildGlowControl();
      glowDotEl.addEventListener('click', (ev) => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        cycleGlow(glowCtx, 'skill', name);
      });
      row.appendChild(glowDotEl);
      applyGlow(glowCtx.registry, row, 'skill', name, glowCtx.overrides);
      applyGlow(glowCtx.registry, glowSwatchEl, 'skill', name, glowCtx.overrides);

      const nameEl = el('span', 'skill-row-name');
      nameEl.appendChild(text(name));
      const countEl = el('span', 'skill-row-count');
      countEl.appendChild(text(String(count)));
      row.appendChild(nameEl);
      row.appendChild(countEl);
      sidebar.appendChild(row);
    }
  }
  body.appendChild(sidebar);

  container.appendChild(body);
}

function toolAccent(name) {
  return TOOL_ACCENTS[name] || null;
}

function chipSkillName(item) {
  return typeof item.input?.skill === 'string' && item.input.skill !== '' ? item.input.skill : null;
}

function buildToolChip(item, onSelect, glowCtx) {
  const chip = el('div', `chip chip-tool status-${item.status}`);
  const key = item.toolUseId == null ? '' : String(item.toolUseId);
  chip.dataset.toolUseId = key;
  chip.dataset.key = key;

  const accent = toolAccent(item.name);
  if (accent) chip.classList.add(accent.className);

  if (item.name === 'Skill' && glowCtx) {
    const skillName = chipSkillName(item);
    if (skillName) applyGlow(glowCtx.registry, chip, 'skill', skillName, glowCtx.overrides);
  }

  const dot = el('span', 'chip-dot');
  chip.appendChild(dot);

  const label = el('span', 'chip-label');
  const prefix = accent ? accent.prefix : '';
  label.appendChild(text(`${prefix}${item.name == null ? '(unknown tool)' : item.name}`));
  chip.appendChild(label);

  const summary = el('span', 'chip-summary');
  summary.appendChild(text(summarizeInput(item.name, item.input)));
  chip.appendChild(summary);

  if (typeof onSelect === 'function') {
    chip.addEventListener('click', () => onSelect(item.toolUseId));
  }

  return chip;
}

function patchToolChip(chip, item, glowCtx) {
  chip.className = `chip chip-tool status-${item.status}`;
  const accent = toolAccent(item.name);
  if (accent) chip.classList.add(accent.className);

  // patchToolChip overwrites className wholesale on every tool_end -- a
  // skill chip's glow class must be re-applied here or it vanishes the
  // moment its tool completes.
  if (item.name === 'Skill' && glowCtx) {
    const skillName = chipSkillName(item);
    if (skillName) applyGlow(glowCtx.registry, chip, 'skill', skillName, glowCtx.overrides);
  }
}

/**
 * Build the DOM node for one model item. For tool items, also returns the
 * chip element itself (distinct from the wrapper) so callers can index it
 * for later status patches and edge-drawing without a querySelector.
 * @param {object} item
 * @param {(key:string) => void} [onSelect] called with the item's stable key on click
 * @returns {{node: Node, chip: Node|null}}
 */
function buildEntryNode(item, onSelect, glowCtx) {
  if (item.kind === 'prompt') {
    const block = el('blockquote', 'entry entry-prompt');
    const key = item.uuid == null ? '' : String(item.uuid);
    block.dataset.key = key;
    block.appendChild(text(item.text));
    if (typeof onSelect === 'function') block.addEventListener('click', () => onSelect(item.uuid));
    return { node: block, chip: null };
  }
  if (item.kind === 'assistant_text') {
    const p = el('p', 'entry entry-assistant-text');
    const key = item.uuid == null ? '' : String(item.uuid);
    p.dataset.key = key;
    p.appendChild(text(item.text));
    if (typeof onSelect === 'function') p.addEventListener('click', () => onSelect(item.uuid));
    return { node: p, chip: null };
  }
  // tool
  const wrap = el('div', 'entry entry-tool');
  const chip = buildToolChip(item, onSelect, glowCtx);
  wrap.appendChild(chip);
  return { node: wrap, chip };
}

/**
 * Build (or reuse) the DOM column for an agent and return its parts.
 * @param {Map<string, object>} columnIndex source -> {columnEl, listEl, headerEl, itemNodes: Map}
 * @param {HTMLElement} board
 * @param {string} source
 * @param {object} agent
 * @param {string|null} sessionTitle
 * @param {(key:string) => void} [onSelect] called with the agent's key when its info button is clicked
 * @param {(source:string) => void} [onToggle] called when the header is clicked to expand/collapse
 * @param {object} [glowCtx] {registry, overrides, storage} for the header's glow color + cycle control
 * @returns {object}
 */
function ensureColumn(columnIndex, board, source, agent, sessionTitle, onSelect, onToggle, glowCtx) {
  let entry = columnIndex.get(source);
  if (entry) return entry;

  const columnEl = el('div', 'agent-column collapsed');
  columnEl.dataset.source = source;

  const headerEl = el('div', 'agent-header');
  headerEl.dataset.key = source;

  const headerTop = el('div', 'agent-header-top');
  const chevronEl = el('span', 'agent-header-chevron');
  chevronEl.appendChild(text('▸'));
  const nameEl = el('div', 'agent-header-name');
  const infoBtn = document.createElement('button');
  infoBtn.type = 'button';
  infoBtn.className = 'agent-header-info';
  infoBtn.setAttribute('aria-label', 'Agent details');
  infoBtn.setAttribute('title', 'Agent details');
  infoBtn.appendChild(text('ⓘ'));
  headerTop.appendChild(chevronEl);
  headerTop.appendChild(nameEl);
  headerTop.appendChild(infoBtn);

  const descEl = el('div', 'agent-header-desc');

  const statusRow = el('div', 'agent-header-status');
  const dotEl = el('span', 'agent-dot');
  const { dot: glowDotEl, swatch: glowSwatchEl } = buildGlowControl();
  const durationEl = el('span', 'agent-duration');
  const countEl = el('span', 'agent-item-count');
  statusRow.appendChild(dotEl);
  statusRow.appendChild(glowDotEl);
  statusRow.appendChild(durationEl);
  statusRow.appendChild(countEl);

  headerEl.appendChild(headerTop);
  headerEl.appendChild(descEl);
  headerEl.appendChild(statusRow);
  columnEl.appendChild(headerEl);

  if (typeof onToggle === 'function') {
    headerEl.addEventListener('click', () => onToggle(source));
  }
  if (typeof onSelect === 'function') {
    infoBtn.addEventListener('click', (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      onSelect(source);
    });
  }

  const listEl = el('div', 'agent-items');
  columnEl.appendChild(listEl);

  board.appendChild(columnEl);

  entry = {
    columnEl,
    headerEl,
    nameEl,
    descEl,
    listEl,
    chevronEl,
    dotEl,
    durationEl,
    countEl,
    expanded: false,
    itemNodes: new Map(),
    glowDotEl,
    glowSwatchEl,
    glowKindName: null,
  };
  columnIndex.set(source, entry);

  if (glowCtx) {
    glowDotEl.addEventListener('click', (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      if (entry.glowKindName) cycleGlow(glowCtx, 'agent', entry.glowKindName);
    });
  }

  updateColumnHeader(entry, source, agent, sessionTitle, glowCtx);
  updateColumnStatus(entry, agent, Date.now());
  return entry;
}

function updateColumnHeader(entry, source, agent, sessionTitle, glowCtx) {
  clearChildren(entry.nameEl);
  clearChildren(entry.descEl);
  let glowName;
  if (source === 'main') {
    entry.nameEl.appendChild(text('Main agent'));
    entry.descEl.appendChild(text(sessionTitle || ''));
    glowName = 'main';
  } else {
    const agentType = (agent && agent.agentType) || 'agent';
    entry.nameEl.appendChild(text(agentType));
    entry.descEl.appendChild(text((agent && agent.description) || ''));
    glowName = agentType;
  }
  entry.glowKindName = glowName;
  if (glowCtx) {
    applyGlow(glowCtx.registry, entry.headerEl, 'agent', glowName, glowCtx.overrides);
    if (entry.glowSwatchEl) applyGlow(glowCtx.registry, entry.glowSwatchEl, 'agent', glowName, glowCtx.overrides);
  }
}

function updateColumnStatus(entry, agent, nowMs) {
  const running = agent.runningTools > 0;
  entry.dotEl.className = `agent-dot ${running ? 'agent-dot-running' : 'agent-dot-idle'}`;

  clearChildren(entry.durationEl);
  const elapsed = agentElapsedMs(agent, nowMs);
  entry.durationEl.appendChild(text(elapsed == null ? '—' : `${running ? 'running ' : ''}${formatDuration(elapsed)}`));

  clearChildren(entry.countEl);
  const n = agent.items.length;
  entry.countEl.appendChild(text(`${n} item${n === 1 ? '' : 's'}`));
}

/**
 * Mount the session view onto `container`, returning a controller with
 * `applyEvent(event)` (routes to model reducer + incremental DOM patch),
 * `setTitle(title)`, and `destroy()`.
 * @param {HTMLElement} container
 * @returns {object}
 */
export function mountSessionView(container) {
  clearChildren(container);

  const header = el('div', 'session-header');
  const backLink = el('a', 'session-back');
  backLink.setAttribute('href', '#/');
  backLink.appendChild(text('← sessions'));
  const titleEl = el('span', 'session-title');
  const statusEl = el('span', 'session-status status-connecting');
  statusEl.appendChild(text('connecting…'));
  header.appendChild(backLink);
  header.appendChild(titleEl);
  header.appendChild(statusEl);
  container.appendChild(header);

  const boardWrap = el('div', 'board-wrap');
  const board = el('div', 'board');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'edges');
  boardWrap.appendChild(board);
  boardWrap.appendChild(svg);
  container.appendChild(boardWrap);

  // Detail pane: exactly one instance, shown/hidden, never rebuilt per
  // click. Fixed-position (see app.css), so where it lives in the DOM
  // tree doesn't affect layout of the board behind it.
  const pane = el('div', 'detail-pane');
  pane.hidden = true;
  const paneHeader = el('div', 'detail-pane-header');
  const paneTitle = el('div', 'detail-pane-title');
  const paneClose = document.createElement('button');
  paneClose.type = 'button';
  paneClose.className = 'detail-pane-close';
  paneClose.setAttribute('aria-label', 'Close');
  paneClose.appendChild(text('×'));
  paneHeader.appendChild(paneTitle);
  paneHeader.appendChild(paneClose);
  const paneBody = el('div', 'detail-pane-body');
  pane.appendChild(paneHeader);
  pane.appendChild(paneBody);
  container.appendChild(pane);

  const model = createModel();
  const columnIndex = new Map();
  let selectedKey = null;

  // Glow theming: overrides are read once per view mount and held for the
  // lifetime of this controller; the registry maps 'kind:name' -> the set
  // of live nodes currently showing that color, so cycling a color updates
  // every node sharing it (header + its own swatch, or a skill chip) in
  // one pass without a full re-render.
  const glowStorage = glowStorageOf();
  const glowCtx = { overrides: loadGlowOverrides(glowStorage), storage: glowStorage, registry: new Map() };

  function toggleColumn(source) {
    const entry = columnIndex.get(source);
    if (!entry) return;
    entry.expanded = !entry.expanded;
    entry.columnEl.className = `agent-column ${entry.expanded ? 'expanded' : 'collapsed'}`;
    clearChildren(entry.chevronEl);
    entry.chevronEl.appendChild(text(entry.expanded ? '▾' : '▸'));
    scheduleRedrawEdges();
  }

  function column(source) {
    const agent = model.agents.get(source);
    return ensureColumn(columnIndex, board, source, agent, model.title, openPane, toggleColumn, glowCtx);
  }

  // Tick running-agent durations once a second; frozen (completed) agents
  // render the same string every tick, so this is cheap and idempotent.
  const durationTimer = setInterval(() => {
    const now = Date.now();
    for (const [source, agent] of model.agents) {
      const entry = columnIndex.get(source);
      if (entry) updateColumnStatus(entry, agent, now);
    }
  }, 1000);

  let redrawScheduled = false;
  function scheduleRedrawEdges() {
    if (redrawScheduled) return;
    redrawScheduled = true;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    raf(() => {
      redrawScheduled = false;
      redrawEdges();
    });
  }

  function redrawEdges() {
    clearChildren(svg);
    let boardRect;
    try {
      boardRect = board.getBoundingClientRect();
    } catch {
      return;
    }
    if (!boardRect || (boardRect.width === 0 && boardRect.height === 0 && boardRect.left === 0 && boardRect.top === 0)) {
      // Headless/stub environment (or not yet laid out) -- no-op.
      return;
    }

    for (const [source, agent] of model.agents) {
      if (source === 'main' || !agent.parentToolUseId) continue;
      const targetEntry = columnIndex.get(source);
      if (!targetEntry) continue;

      // Find the chip carrying this parentToolUseId across all columns.
      let sourceChipEl = null;
      for (const entry of columnIndex.values()) {
        const found = entry.itemNodes.get(agent.parentToolUseId);
        if (found) {
          sourceChipEl = found;
          break;
        }
      }
      if (!sourceChipEl) continue;

      let fromRect, toRect;
      try {
        fromRect = sourceChipEl.getBoundingClientRect();
        toRect = targetEntry.headerEl.getBoundingClientRect();
      } catch {
        continue;
      }
      if (!fromRect || !toRect) continue;
      if (fromRect.width === 0 && fromRect.height === 0 && fromRect.left === 0 && fromRect.top === 0) continue;

      const x1 = fromRect.right - boardRect.left + board.scrollLeft;
      const y1 = fromRect.top + fromRect.height / 2 - boardRect.top + board.scrollTop;
      const x2 = toRect.left - boardRect.left + board.scrollLeft;
      const y2 = toRect.top + toRect.height / 2 - boardRect.top + board.scrollTop;
      const dx = Math.max(40, (x2 - x1) / 2);

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute(
        'd',
        `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      );
      path.setAttribute('class', 'edge-path');
      svg.appendChild(path);
    }
  }

  board.addEventListener('scroll', scheduleRedrawEdges);
  let resizeHandler = null;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    resizeHandler = scheduleRedrawEdges;
    window.addEventListener('resize', resizeHandler);
  }

  // ---------------- Detail pane ----------------

  function buildSection(labelText, bodyText, extraClass) {
    const section = el('div', `detail-section${extraClass ? ` ${extraClass}` : ''}`);
    const label = el('div', 'detail-section-label');
    label.appendChild(text(labelText));
    const pre = el('pre', 'detail-pre');
    pre.appendChild(text(formatForDisplay(bodyText)));
    section.appendChild(label);
    section.appendChild(pre);
    return section;
  }

  function renderToolDetail(detail) {
    const item = detail.item;
    clearChildren(paneTitle);
    paneTitle.appendChild(text(item.name == null ? '(unknown tool)' : item.name));

    const meta = el('div', 'detail-meta');
    meta.appendChild(text(`status: ${item.status}`));
    if (item.ts) {
      const tsSpan = el('span', 'detail-meta-ts');
      tsSpan.appendChild(text(` · ${item.ts}`));
      meta.appendChild(tsSpan);
    }
    paneBody.appendChild(meta);

    paneBody.appendChild(buildSection('Input', safeStringifyPretty(item.input)));

    if (item.status === 'running') {
      const running = el('div', 'detail-section');
      const label = el('div', 'detail-section-label');
      label.appendChild(text(item.status === 'error' ? 'error output' : 'Output'));
      const stillRunning = el('div', 'detail-still-running');
      stillRunning.appendChild(text('still running…'));
      running.appendChild(label);
      running.appendChild(stillRunning);
      paneBody.appendChild(running);
    } else {
      const isError = item.status === 'error';
      paneBody.appendChild(
        buildSection(isError ? 'error output' : 'Output', item.result == null ? '' : String(item.result), isError ? 'detail-error' : '')
      );
    }
  }

  function renderAgentDetail(detail) {
    const agent = detail.agent;
    clearChildren(paneTitle);
    paneTitle.appendChild(text(agent.agentType || agent.agentId || 'agent'));

    const meta = el('div', 'detail-meta');
    meta.appendChild(text(`agentId: ${agent.agentId == null ? '' : agent.agentId}`));
    paneBody.appendChild(meta);

    paneBody.appendChild(buildSection('Description', agent.description || ''));
    paneBody.appendChild(buildSection('parentToolUseId', agent.parentToolUseId || ''));
    paneBody.appendChild(
      buildSection('Spawn prompt', detail.spawnPrompt == null ? 'spawn prompt unavailable' : detail.spawnPrompt)
    );
  }

  function renderTextDetail(detail) {
    const item = detail.item;
    clearChildren(paneTitle);
    paneTitle.appendChild(text(item.kind === 'prompt' ? 'Prompt' : 'Assistant text'));
    paneBody.appendChild(buildSection('Text', item.text || ''));
  }

  function renderPane() {
    clearChildren(paneBody);
    if (selectedKey == null) return;
    const detail = getDetail(model, selectedKey);
    if (!detail) {
      clearChildren(paneTitle);
      paneTitle.appendChild(text('Not found'));
      return;
    }
    if (detail.kind === 'tool') {
      renderToolDetail(detail);
    } else if (detail.kind === 'agent') {
      renderAgentDetail(detail);
    } else {
      renderTextDetail(detail);
    }
  }

  function openPane(key) {
    selectedKey = key;
    renderPane();
    pane.hidden = false;
  }

  function closePane() {
    selectedKey = null;
    pane.hidden = true;
  }

  paneClose.addEventListener('click', closePane);

  let keydownHandler = null;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    keydownHandler = (ev) => {
      if (ev && ev.key === 'Escape') closePane();
    };
    window.addEventListener('keydown', keydownHandler);
  }

  function setTitle(title) {
    clearChildren(titleEl);
    titleEl.appendChild(text(title || ''));
    const mainEntry = columnIndex.get('main');
    if (mainEntry) updateColumnHeader(mainEntry, 'main', ensureAgent(model, 'main'), title, glowCtx);
  }

  function setStatus(state) {
    statusEl.className = `session-status status-${state}`;
    clearChildren(statusEl);
    statusEl.appendChild(text(state === 'live' ? 'live' : 'reconnecting…'));
  }

  function handleEvent(event) {
    const change = applyEvent(model, event);
    if (!change) return;

    if (change.kind === 'title') {
      setTitle(change.title);
      return;
    }

    if (change.kind === 'spawn') {
      const agent = model.agents.get(change.source);
      const entry = column(change.source);
      updateColumnHeader(entry, change.source, agent, model.title, glowCtx);
      updateColumnStatus(entry, agent, Date.now());
      scheduleRedrawEdges();
      return;
    }

    if (change.kind === 'item') {
      const agent = model.agents.get(change.source);
      const entry = column(change.source);
      const { node, chip } = buildEntryNode(change.item, openPane, glowCtx);
      entry.listEl.appendChild(node);
      if (change.item.kind === 'tool' && chip) {
        entry.itemNodes.set(change.item.toolUseId, chip);
      }
      updateColumnStatus(entry, agent, Date.now());
      scheduleRedrawEdges();
      return;
    }

    if (change.kind === 'patch') {
      const entry = columnIndex.get(change.source);
      if (entry) {
        const chipEl = entry.itemNodes.get(change.item.toolUseId);
        if (chipEl) patchToolChip(chipEl, change.item, glowCtx);
        updateColumnStatus(entry, model.agents.get(change.source), Date.now());
      }
      // Live-update the open pane in place if it's showing this exact
      // tool -- driven by the same event-apply path, not a timer.
      if (!pane.hidden && selectedKey === change.item.toolUseId) {
        renderPane();
      }
      return;
    }
  }

  function destroy() {
    clearInterval(durationTimer);
    glowCtx.registry.clear();
    board.removeEventListener('scroll', scheduleRedrawEdges);
    if (resizeHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', resizeHandler);
    }
    if (keydownHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', keydownHandler);
    }
  }

  return { model, handleEvent, setTitle, setStatus, destroy, redrawEdges };
}

// ---------------------------------------------------------------------
// App wiring: routing, picker polling, stream lifecycle.
// ---------------------------------------------------------------------

/**
 * Wire the whole app onto the real DOM. Never called at module-evaluation
 * time -- only from index.html's bootstrap script (or a test's own
 * equivalent) so importing this module under Node stays side-effect-free.
 */
export function main() {
  const pickerEl = document.getElementById('picker');
  const sessionEl = document.getElementById('session');

  let overviewTimer = null;
  let overviewStream = null;
  let overviewModel = null;
  let overviewDirty = false;
  let currentStream = null;
  let currentSessionController = null;

  function onSelectSession(slug, sessionId) {
    window.location.hash = sessionHash(slug, sessionId);
  }

  // One-shot fetch of installed skills for the sidebar. Any failure (no
  // fetch in the environment, network error, non-array body) yields [].
  function fetchAvailableSkills() {
    try {
      if (typeof fetch !== 'function') return Promise.resolve([]);
      return fetch('/api/skills')
        .then((r) => (r && r.ok ? r.json() : []))
        .then((names) => (Array.isArray(names) ? names : []))
        .catch(() => []);
    } catch {
      return Promise.resolve([]);
    }
  }

  function stopOverview() {
    if (overviewStream) {
      overviewStream.close();
      overviewStream = null;
    }
    if (overviewTimer !== null) {
      clearInterval(overviewTimer);
      overviewTimer = null;
    }
    overviewModel = null;
    overviewDirty = false;
  }

  function stopStream() {
    if (currentStream) {
      currentStream.close();
      currentStream = null;
    }
    if (currentSessionController) {
      currentSessionController.destroy();
      currentSessionController = null;
    }
  }

  function showOverview() {
    stopOverview();
    stopStream();
    sessionEl.hidden = true;
    pickerEl.hidden = false;

    overviewModel = createOverviewModel();
    overviewDirty = false;

    const modelRef = overviewModel;
    fetchAvailableSkills().then((names) => {
      // The overview may have been torn down (or remounted fresh) while the
      // fetch was in flight -- only apply to the model it was started for.
      if (overviewModel !== modelRef) return;
      modelRef.availableSkills = names;
      overviewDirty = true;
    });
    // Overrides are read once per view mount (not once per render call --
    // the overview re-renders on a coalesced dirty tick) and held for this
    // mount's lifetime so a color chosen mid-session survives every
    // subsequent full rebuild.
    const glowState = { overrides: loadGlowOverrides(glowStorageOf()), storage: glowStorageOf() };
    // Same per-mount-lifetime pattern as glowState: a module-level object
    // would survive remounts and could suppress or double-fire
    // notifications after navigating away and back.
    const notifyState = {
      enabled: loadNotifyEnabled(glowStorageOf()),
      storage: glowStorageOf(),
      lastAttention: new Map(),
    };
    const markOverviewDirty = () => {
      overviewDirty = true;
    };
    renderOverview(pickerEl, overviewModel, onSelectSession, glowState, notifyState, markOverviewDirty);

    const source = new EventSource('/api/overview');
    overviewStream = source;
    source.onmessage = (msg) => {
      let ev;
      try {
        ev = JSON.parse(msg.data);
      } catch {
        return;
      }
      const change = applyOverviewEvent(overviewModel, ev);
      if (change) overviewDirty = true;
    };

    // Busy sessions can emit many events per second; coalesce into a
    // single re-render per tick rather than rendering per event. Attention
    // state changes with the clock even without new events (a running
    // tool crosses the 2-minute threshold), so while there's any live
    // session with a tool still running, treat every tick as dirty --
    // cheap, since render already rebuilds fully each call.
    overviewTimer = setInterval(() => {
      const dirty = overviewDirty || hasLiveRunningTools(overviewModel);
      if (!dirty) return;
      overviewDirty = false;
      renderOverview(pickerEl, overviewModel, onSelectSession, glowState, notifyState, markOverviewDirty);
    }, 1000);
  }

  function showSession(slug, sessionId) {
    stopOverview();
    stopStream();
    pickerEl.hidden = true;
    sessionEl.hidden = false;

    const controller = mountSessionView(sessionEl);
    currentSessionController = controller;

    const url = `/api/stream?slug=${encodeURIComponent(slug)}&session=${encodeURIComponent(sessionId)}`;
    const source = new EventSource(url);
    currentStream = source;

    source.onopen = () => controller.setStatus('live');
    source.onerror = () => controller.setStatus('reconnecting');
    source.onmessage = (msg) => {
      let event;
      try {
        event = JSON.parse(msg.data);
      } catch {
        return;
      }
      controller.handleEvent(event);
    };
  }

  function route() {
    const parsed = parseHash(window.location.hash);
    if (parsed.name === 'session') {
      showSession(parsed.slug, parsed.sessionId);
    } else {
      showOverview();
    }
  }

  window.addEventListener('hashchange', route);
  route();
}
