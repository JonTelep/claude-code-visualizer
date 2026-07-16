# FABLE-PROMPTS-2.md — Overview dashboard: live grid, skill sidebar, glow theming (Phase 2)

A series of standalone implementation prompts for `visualize-claude-code`, designed to be
handed one at a time to a Claude agent for implementation, with each result reviewed before
the next prompt runs. Phase 1 (docs/prompts/FABLE-PROMPTS-1.md) built the parser, server,
per-session flow board, and detail pane. Phase 2 replaces the plain session picker with a
**live overview dashboard**: a minimal grid of session cards showing what every live Claude
Code session is currently doing, headline counts of live sessions and running subagents, a
sidebar of skill-usage counts by skill name, and a dark glow theme where every agent type
and skill name gets its own configurable glow color. Design priority, in the user's words:
**legible more than beautiful — accurately showing what's happening.**

Read `CONVENTIONS.md` at the repo root before starting any prompt — it anchors the
commands, invariants, and vocabulary this series assumes.

**Baseline:** these prompts were authored against the working tree at commit `49c82d7`
**plus its uncommitted changes** (collapsed columns, per-agent `runningTools`/`firstTs`/
`lastTs`, duration rows in `public/app.js`, `public/app.css`, `test/ui-dom.test.js`).
Commit that working state before running Prompt 1. If `public/app.js` has no
`runningTools` field on agents (search for `runningTools`), the baseline is wrong — stop
and report.

**The non-negotiable outcome of this phase:** with `CLAUDE_PROJECTS_DIR` pointed at a
fixture directory, appending a `Skill` tool_use line to a *live* session's transcript
causes a `session_event`-wrapped `tool_start` carrying that session's `slug` and
`sessionId` to arrive on `GET /api/overview` within 2 seconds, with no duplicate delivery
and clean teardown. Prompt 1 enforces this permanently with the flagship test
`test/e2e-overview.test.js` (`e2e: overview stream aggregates live sessions and delivers
appended events within 2s`), run by `node --test` — it must stay green forever. Prompt 2's
reducer tests lock the client-side derivations on top of it: live-session count,
running-subagent count, and per-skill usage counts.

**Scope guard — this phase deliberately does NOT do:** any npm dependency, bundler, or
framework (unchanged hard rule — `package.json` must never gain `dependencies`/
`devDependencies`); no server-side stat computation (counts are derived client-side from
the frozen event vocabulary); no changes to the per-session view's data flow or to
`GET /api/stream`; no tailing of non-live sessions (dead sessions appear in the grid from
the listing only); no token/cost analytics; no search/filtering; no light theme or theme
toggle (one dark theme); no arbitrary color picker (glow colors cycle through a fixed
8-color palette — a free-form picker is Phase 3 if ever); no canvas/WebGL, no particle
effects; no virtualized rendering.

**How to use:** paste one prompt (the full section between `---` separators) into a fresh
session with cwd `/home/telep/Projects/visualize-claude-code`. Prompts assume the ones
before them have landed — run them in order. Each prompt is self-contained: it references
only artifacts that exist in the repo by the time it runs. If a referenced file or export
does not exist, that signals a prerequisite session did not land — stop and report rather
than improvise.

**Review loop:** after each prompt lands, review the diff for correctness, test honesty
(do the tests actually exercise the claim? could they pass with the feature broken?), and
scope creep — especially any new npm dependency (automatic reject) and any edit to frozen
files. Loop fixes back to the same agent until the prompt's acceptance criteria pass, then
move on.

**Sequencing:** 1 → 2 → 3 strictly. Nothing is parallelizable — Prompt 2 renders Prompt
1's stream; Prompt 3 themes Prompt 2's DOM.

**Human checkpoint recommended:** run Prompt 1 in plan mode and review the plan before
letting it code — it owns the new wire wrapper and the aggregator lifecycle, the largest
blast radius in the series. Prompts 2 and 3 are partly visual: after each lands, run
`node server.js`, open `http://localhost:3000`, and confirm against a real live session
(details in each prompt's guardrails).

---

## Prompt 1: Overview aggregation stream — `lib/overview.js`, `GET /api/overview`, and the flagship test

**Goal:** A server-side aggregator that watches the whole projects directory and streams,
over one SSE connection, (a) periodic session-list snapshots and (b) every normalized
event from every *live* session, each wrapped with its session identity. This is the
transport for the Phase 2 dashboard. **No frontend changes in this prompt** — `public/`
is untouched; Prompt 2 renders this stream.

**Prerequisite check:** `lib/sessions.js` must export `listSessions` (lib/sessions.js:123)
and `lib/tailer.js` must export `createSessionTailer` with signature
`{projectsDir, slug, sessionId, onEvent}` → `{start, stop}` (lib/tailer.js:42). If either
is missing or shaped differently, stop and report.

**Affected packages:** `lib/overview.js` (new), `server.js` (one new route + its handler),
`test/e2e-overview.test.js` (new). **Frozen:** `lib/parser.js`, `lib/tailer.js`,
`lib/sessions.js`, everything in `public/`, all existing test files. If the aggregator
seems to need a change to the tailer or parser, stop and report.

**Details:**

- **`lib/overview.js` — one export:**
  `export function createOverviewAggregator({projectsDir, onEvent})` returning
  `{start(), stop()}`. Follow the structural idioms of `lib/tailer.js` (module comment
  explaining the design, `setTimeout`-chained ticks, a `stopped` flag, "a single bad poll
  must never kill the aggregator" — mirror lib/tailer.js:143-151).
- **Poll loop:** every `SESSIONS_POLL_INTERVAL_MS = 2000` ms (module constant; the
  per-session tailers keep their own 500 ms cadence — lib/tailer.js:14), call
  `listSessions(projectsDir)` and:
  1. Emit one `{type:'sessions_snapshot', sessions}` via `onEvent`, where `sessions` is
     the exact array `listSessions` returned (fields `projectSlug, sessionId, title, cwd,
     mtimeMs, sizeBytes, live` — lib/sessions.js:172-180). Emit it on **every** poll, even
     when unchanged — the client uses it as its clock for `live` flips; do not build a
     diffing layer.
  2. For each session with `live:true` that has no tailer yet (key the registry Map by
     `` `${projectSlug}/${sessionId}` ``), create a `createSessionTailer` whose `onEvent`
     wraps each normalized event as
     `{type:'session_event', slug: projectSlug, sessionId, event}` and forwards it to the
     aggregator's `onEvent`, then `start()` it. The inner `event` is the frozen Phase 1
     vocabulary (`session_title`/`prompt`/`assistant_text`/`tool_start`/`tool_end`/
     `agent_spawn`, lib/parser.js:100-216), passed through byte-for-byte — **add no
     fields to inner events and never re-emit them unwrapped.**
- **Tailer lifecycle, decided:** once created, a session's tailer runs until the
  aggregator's `stop()` — it is **never** stopped when the session goes non-live and
  never re-created. (A stopped-then-recreated tailer would replay from byte 0 and
  duplicate every event on the stream; keeping it alive costs one cheap 500 ms `stat`
  loop per session that was ever live during this connection.) Sessions that are not
  live when observed are never tailed at all — their history is deliberately absent from
  this stream. A session that *becomes* live later is picked up by a subsequent poll via
  the same ensure-tailer path.
- **`start()`** fires the first poll immediately (same pattern as lib/tailer.js:153-157),
  so the first `sessions_snapshot` and the live sessions' replays begin on connect.
  **`stop()`** is idempotent: clear the pending timeout, stop every tailer in the
  registry.
- **Server route:** in `requestListener` (server.js:174-203), add
  `if (pathname === '/api/overview')` **before** the `/api/*` 404 catch-all
  (server.js:196-199), dispatching to a new `handleOverview(req, res, projectsDir,
  onStreamOpen, onStreamClose)`. It takes **no query params** (nothing to validate) and
  there is no pre-open `stat` gate, so the disconnect-during-stat dance of
  `handleStream` (server.js:106-126) is unnecessary — but every SSE mechanic from
  `openStream` (server.js:128-171) applies identically: same headers +
  `res.flushHeaders()`, `: keepalive\n\n` every `KEEPALIVE_MS` (server.js:20), each event
  as one `data: <JSON.stringify(event)>\n\n` frame, call `onStreamOpen()` on open and a
  once-guarded `cleanup()` on `req`/`res` close that clears the keepalive interval, stops
  the aggregator, and calls `onStreamClose()` — so `activeStreams()` (accessor at
  server.js:231, backed by the inc/dec helpers at server.js:216-221) counts overview
  connections too. **No `.unref()` on any timer** (it fakes out the
  teardown checks). One aggregator per connection — do not build a shared fan-out hub
  (same decision as Phase 1's one-tailer-per-connection, and it keeps `stop()` semantics
  trivial).
- Scope creep, named: no counts, sums, or any derived stats computed server-side (that is
  Prompt 2's client reducer); no new fields on `listSessions` results; no changes to
  `GET /api/sessions` or `GET /api/stream`; no config knobs for the poll interval; no
  per-session include/exclude params on `/api/overview`.

**Testing:** `test/e2e-overview.test.js`, using `node:test` + `node:assert`, importing
`startServer` from `../server.js` (never shelling out), following the mkdtemp-copy +
plain-`http.get` SSE pattern of `test/e2e-replay.test.js` (its flagship at
test/e2e-replay.test.js:98).

- **The flagship test — name it exactly
  `e2e: overview stream aggregates live sessions and delivers appended events within 2s`
  and comment that it is Phase 2's non-negotiable outcome and must stay green forever.**
  Procedure: copy `test/fixtures/sample-project` into a fresh `fs.mkdtemp` dir (copying
  resets mtimes to now, so the fixture session `aaaa1111-2222-3333-4444-555566667777`
  under slug `-home-user-demo` is `live:true` for 30 s). Additionally copy the main
  fixture `.jsonl` to a second session file `bbbb1111-2222-3333-4444-555566667777.jsonl`
  in the same slug dir (no subagents dir) and set its mtime 10 minutes into the past with
  `fs.utimes` — a **dead** session. `startServer({port: 0, projectsDir: tmp})`, open
  `GET /api/overview`, parse `data:` frames, then assert:
  1. A `sessions_snapshot` arrives listing both sessions, with `live:true` for `aaaa…`
     and `live:false` for `bbbb…`.
  2. Replay `session_event`s arrive with `slug:'-home-user-demo'` and
     `sessionId:'aaaa1111-2222-3333-4444-555566667777'`, and the inner events include —
     in order — the fixture's `session_title`, `prompt`, `tool_start`(Bash),
     `tool_start`(Skill), both `tool_end`s, `tool_start`(Agent), and the `agent_spawn`
     with `parentToolUseId:'toolu_fixture_agent_1'` (assert the ordered inner
     type/name sequence, not counts — a wrapper that mangles or reorders inner events
     must fail here).
  3. While the stream stays open, append to the **live** session's main transcript one
     assistant line containing a `tool_use` with `name:'Skill'`,
     `id:'toolu_overview_live_1'`, `input:{skill:'dataviz'}` (mirror the append shape
     used in test/e2e-replay.test.js). The wrapped `tool_start` for it must arrive in
     **under 2000 ms** of the write.
  4. Keep the stream open ≥1.2 s more (≥2 poll ticks) and assert exactly ONE
     `session_event` with inner `toolUseId:'toolu_overview_live_1'` was ever received
     (offsets-only-forward survives the wrapper), and that ZERO `session_event`s ever
     carried `sessionId:'bbbb…'` (dead sessions are never tailed — this pins the
     live-only decision).
  5. Close the client, poll `activeStreams()` to 0 (fail after 1 s), `server.close()`,
     and the test process must exit on its own — a hang means a leaked tailer or timer
     inside the aggregator and is a failure.
- A second top-level test: `stop() is idempotent and halts all polling` — construct
  `createOverviewAggregator` directly against the tmp dir, `start()`, wait for the first
  `onEvent`, `stop()` twice (no throw), then assert no further `onEvent` calls occur
  over **at least 2200 ms** — the observation window must exceed
  `SESSIONS_POLL_INTERVAL_MS` (2000 ms), or a `stop()` that fails to clear the pending
  poll timeout passes anyway because the next poll simply hasn't come due yet. (The
  tailers' 500 ms cadence is covered by the same window.)
- All existing tests pass byte-unmodified — run the whole suite, not just the new file.

**Invariants:** `lib/parser.js`, `lib/tailer.js`, `lib/sessions.js`, and everything under
`public/` byte-identical (`git diff --stat` must show only `server.js`,
`lib/overview.js`, `test/e2e-overview.test.js`). `GET /api/sessions` and
`GET /api/stream` behavior unchanged (their tests prove it). Server still binds
`127.0.0.1` only (server.js:229). `package.json` unchanged. The inner `event` objects on
the wire are byte-identical to what the Phase 1 stream would carry.

**Guardrails (mandatory):**
- Run `timeout 60 node --test; echo "exit:$?"` and require `exit:0` before finishing —
  exit 124 means leaked handles and is a hard failure, not an inconclusive result.
- You MUST run the server against the real `~/.claude/projects` once (`node server.js`,
  then `curl -sN localhost:3000/api/overview | head -40`) and confirm a
  `sessions_snapshot` frame and — if any session is currently live — wrapped
  `session_event` frames stream out. Editing server code without exercising it against
  real data does not count as done; if the environment blocks this, your summary must
  say so explicitly.
- If `createSessionTailer` or `listSessions` behaves differently than described above,
  stop and report — do not patch `lib/tailer.js` or `lib/sessions.js`.
- If the codebase contradicts anything stated above, stop and report the discrepancy
  instead of improvising a workaround.
- Do not commit or push unless explicitly asked.

---

## Prompt 2: Overview dashboard UI — stat tiles, session grid, skill sidebar

**Goal:** Replace the session picker page's contents with the overview dashboard, driven
by `GET /api/overview`: a top bar with two stat tiles (**live sessions**, **subagents
running**), a responsive grid of session cards (live ones showing their current activity),
and a right sidebar listing per-skill usage counts. The picker's job (click a session →
its flow board) is preserved: clicking a card navigates to the existing
`#/s/<slug>/<sessionId>` view, which is untouched. Layout stays minimal and legible —
counts and one activity line per card, no decoration beyond what this prompt specifies.

**Prerequisite check:** `GET /api/overview` must exist and stream `sessions_snapshot`
(`{type, sessions}` with `listSessions`-shaped entries) and `session_event`
(`{type, slug, sessionId, event}` wrapping the frozen Phase 1 vocabulary), as locked by
`test/e2e-overview.test.js`. If that test file or the route is missing, stop and report.

**Affected packages:** `public/app.js`, `public/app.css`, `test/overview-ui.test.js`
(new — reducer/selector claims), `test/ui-dom.test.js` (extend + one authorized
modification, see Testing). **Frozen:** `server.js`, `lib/`, `public/index.html` (the
`#picker` container is reused as the overview mount point — do not rename it),
`test/parser.test.js`, `test/sessions.test.js`, `test/e2e-replay.test.js`,
`test/e2e-overview.test.js`, `test/static.test.js` untouched. If the UI seems to need a
new endpoint, a new event field, or an index.html change, stop and report.

**Details:**

- **Model first, DOM second — new pure exports in `public/app.js`,** placed with the
  existing pure section and never touching `document`/`window` at import time
  (public/app.js:4-8 states this contract; test/static.test.js:76 gates syntax):
  - `createOverviewModel()` →
    `{sessions: [], sessionModels: Map, lastTool: Map, skillCounts: Map}` — keys of
    `sessionModels` and `lastTool` are `` `${slug}/${sessionId}` ``. Mind the field-name
    mismatch on the wire: derive the key as `` `${ev.slug}/${ev.sessionId}` `` from a
    `session_event` wrapper but `` `${session.projectSlug}/${session.sessionId}` `` from a
    snapshot entry (`listSessions` uses `projectSlug` — lib/sessions.js:172-180; the
    wrapper uses `slug`). Getting this wrong silently breaks every session↔model join.
  - `applyOverviewEvent(model, ev)` → change descriptor or `null`:
    - `sessions_snapshot` → replace `model.sessions` with `ev.sessions`; return
      `{kind:'snapshot'}`.
    - `session_event` → ensure a per-session model via the existing `createModel()`
      (public/app.js:56) and delegate the inner event to the existing
      `applyEvent(sessionModel, ev.event)` (public/app.js:102) — **reuse the Phase 1
      reducer; do not re-implement tool joining or `runningTools` accounting.** Then:
      if the inner event is a `tool_start`, set `model.lastTool` for the session to the
      item the reducer just created (read it from the returned change descriptor's
      `.item`); if that `tool_start` has `name === 'Skill'`, increment
      `model.skillCounts` under the key
      `typeof ev.event.input?.skill === 'string' && ev.event.input.skill !== ''
      ? ev.event.input.skill : '(unknown)'`. (Counting on `tool_start` is exact: the
      parser emits exactly one per `tool_use` block and the tailer never re-reads bytes,
      so no dedup layer is needed.) Return `{kind:'update', key}`.
    - anything else → `null`.
  - Selectors (exported, pure — each takes only the overview model):
    - `liveSessionCount(model)` — count of `model.sessions` entries with `live === true`.
    - `runningAgentCount(model)` — across sessions whose latest snapshot entry says
      `live:true`, the number of tool items in that session's **main** agent
      (`sessionModel.agents.get('main')`) with `name === 'Agent'` or `name === 'Task'`
      and `status === 'running'`. This is the decided definition of "a running
      subagent": an agent runs exactly while its spawning Agent/Task tool call is
      running (both names occur in real transcripts — the meta file's `toolUseId`
      matches a `tool_use` named `Agent` or `Task`). Count by scanning main's `items`;
      do not add new counters to the Phase 1 reducer.
    - `skillCountsSorted(model)` — `[name, count]` pairs sorted count-descending, then
      name-ascending for ties (deterministic sidebar order).
- **Rendering, decided:** export `renderOverview(container, model, onSelect)` — a full
  rebuild of the container, like the current `renderPicker` (public/app.js:423), reusing
  its helpers (`el`, `text`, `relativeTime`, `formatBytes`, `summarizeInput`). Structure:
  - `.overview-topbar`: heading "Sessions" plus two `.stat-tile`s — big number over a
    small label, labels exactly `live sessions` and `subagents running`.
  - `.overview-body`: flex row of `.overview-grid` (CSS grid,
    `repeat(auto-fill, minmax(280px, 1fr))`) and `.overview-sidebar` (fixed ~240 px).
  - One `.session-card` per `model.sessions` entry, in the API's order (already
    mtime-desc): title line with the existing `.live-badge` when live
    (public/app.css:113), cwd line, meta line (`relativeTime` + `formatBytes`). Live
    sessions that have a per-session model additionally show: a counts line
    `` `${a} subagents · ${t} tools running` `` (a = non-main entries of
    `sessionModel.agents`; t = sum of `runningTools` across its agents —
    public/app.js:77) and one `.card-activity` line for `model.lastTool.get(key)`: a
    status dot, the tool name, and `summarizeInput(name, input)` in the existing
    monospace-summary style. The dot markup, decided: the existing dot rules are
    descendant selectors (`.chip.status-ok .chip-dot` — public/app.css:353-371), so the
    activity line must nest the dot inside an element carrying both classes:
    `<span class="chip status-${item.status}"><span class="chip-dot"></span></span>` —
    a bare `.chip-dot` with a status class on itself never gets colored. Dead
    sessions show no activity or counts line — they are not tailed, and rendering stale
    zeros would be *inaccurate*, which this dashboard must never be.
  - `.overview-sidebar`: heading "Skills used", one `.skill-row` per
    `skillCountsSorted` entry — skill name + count; empty state text
    "No skills used yet."
  - Card click (and Enter/Space, mirroring the picker rows' keyboard handling at
    public/app.js:468-475) calls `onSelect(projectSlug, sessionId)`.
- **Wiring in `main()`, decided:** rework `showPicker` (public/app.js:1030-1038) into
  the overview: on entering `#/`, open exactly one
  `new EventSource('/api/overview')`, feed every message through
  `applyOverviewEvent`, and set a dirty flag; one `setInterval` at 1000 ms re-renders
  via `renderOverview` only when dirty (a busy session emits many events per second —
  never render per event; snapshot cadence is 2 s so a 1 s coalesced render keeps the
  page honest without thrash). Render once immediately on mount (empty model → empty
  grid + zero tiles). On navigating away: close the EventSource and clear the interval —
  the "exactly one timer / exactly one open stream" invariant now applies to the
  overview too. **Delete `refreshPicker` and the 5 s `fetch` polling**
  (public/app.js:1017-1038) **and delete `renderPicker` itself** — it lives far from the
  wiring, at public/app.js:423-480; removing only the 1017-1038 range leaves it behind as
  dead code. The snapshot stream replaces them; `GET /api/sessions` itself stays (it is
  server-tested and part of the API surface).
- **Security, restated:** every string derived from snapshots or events (titles, cwds,
  skill names, tool summaries) reaches the DOM via `textContent`/`createTextNode` only —
  `innerHTML` with derived data remains forbidden. Skill names in particular are
  attacker-adjacent text (they come from transcript tool inputs).
- Scope creep, named: no glow/color theming (Prompt 3 — do not add palette CSS now
  beyond neutral panel styles); no filtering, search, or sort controls; no per-card
  history lists or sparklines; no expanding cards in place (navigation is the detail
  view); no reordering animation; no localStorage; no server or `lib/` edits.

**Testing:**

- `test/overview-ui.test.js` (pure, no DOM stub) — claims to prove:
  - `sessions_snapshot` replaces `model.sessions` wholesale (apply two snapshots, assert
    the second wins).
  - Two `session_event`s for two different sessions build two independent per-session
    models: a `tool_start` applied under session A's key exists in A's model and not in
    B's (this pins the keying; a reducer that shares one `createModel()` must fail).
  - Skill counting: `Skill` tool_starts with `input.skill` `'dataviz'`, `'dataviz'`,
    `'verify'` yield exactly `Map {dataviz: 2, verify: 1}`; a `Skill` tool_start with a
    missing or empty `input.skill` counts under `'(unknown)'`; a non-Skill `tool_start`
    and a `tool_end` change no counts.
  - `runningAgentCount`: build a model with (a) a live session whose main has an `Agent`
    tool item `status:'running'` and a `Task` tool item `status:'running'` plus a `Bash`
    item `status:'running'`, (b) the same session's main having one `Agent` item already
    `status:'ok'`, and (c) a **dead** session (snapshot `live:false`) whose main has an
    `Agent` item `status:'running'`. Assert the count is exactly 2 — Bash never counts,
    completed spawns never count, dead sessions never count (the dead-session decoy is
    what proves the live-filter; without it the test passes on a filterless
    implementation).
  - `liveSessionCount` on a mixed snapshot; `skillCountsSorted` ordering (count desc,
    name asc on ties).
- `test/ui-dom.test.js` (extend, DOM stub from test/dom-stub.js — note its selector
  support is `#id`/`.class`/tag only, and `getBoundingClientRect` is always zero):
  - Build an overview model by applying a snapshot (two sessions, one live) plus
    session_events giving the live one a running `Agent` tool and a `Skill` tool_start
    (`input.skill:'dataviz'`); call `renderOverview` directly and assert: two
    `.session-card`s; exactly one `.live-badge`; the stat tiles' text contains `1` (live
    sessions) and `1` (subagents running); the sidebar has a `.skill-row` whose text
    contains `dataviz` and `1`; the live card's `.card-activity` exists and the dead
    card has none. Dispatch `click` on a card and assert `onSelect` got that card's
    slug + sessionId.
  - **Authorized modification (the only one):** the existing test
    `ui-dom: navigating picker -> session -> picker clears every interval and closes
    every stream` currently assumes the fetch-polling picker; update its assertions to
    the overview wiring while **preserving its existing double round-trip structure**
    (`#/` → session → `#/` → session → `#/`). With one stream opened per view entered,
    the final assertions become: `StubEventSource.openCount === 5` (overview, session,
    overview, session, overview) with `closeCount === 4` — exactly one stream open at
    the end, the final overview's, whose `url` is `/api/overview`; and every interval
    created was cleared except the single active overview render timer
    (`intervalCounters.active.size === 1`). Any other change to existing test
    expectations is a red flag — justify each one (there should be none).
- `node --check public/app.js` still passes (existing gate, test/static.test.js:76). The
  no-external-URLs test (test/static.test.js:62) still passes.

**Invariants:** `server.js`, `lib/`, `public/index.html`, and all Phase 1 + Prompt 1
tests except the one authorized `ui-dom` modification untouched and green. The session
view (`#/s/…`), its reducer, `getDetail`, and the detail pane behave identically —
`applyEvent`/`createModel` may not change. Event vocabulary and wire shapes unchanged.
Zero external URLs in `public/`. `package.json` unchanged.

**Guardrails (mandatory):**
- Run `timeout 60 node --test; echo "exit:$?"` and require `exit:0` before finishing.
- You MUST run `node server.js` against the real `~/.claude/projects`, load
  `http://localhost:3000`, and confirm: the grid shows your real sessions; with a live
  Claude Code session running, its card shows a current activity line and the tiles/
  sidebar move as it works; clicking a card opens the unchanged session board;
  navigating overview → session → overview repeatedly leaves at most one open `stream`
  request in the dev-tools network tab. If you cannot open a browser in this
  environment, state exactly that and list what `test/ui-dom.test.js` verified instead.
- If the SSE frames observed from the real server differ in shape from this prompt, stop
  and report — do not adapt the UI to an undocumented shape.
- Do not commit or push unless explicitly asked.

---

## Prompt 3: Glow theming — per-type colors, click-to-cycle, persistence

**Goal:** The dark theme gains a glow system: every agent type and every skill name is
assigned one of 8 palette colors, rendered as a soft glow (border + box-shadow — never a
text-color change) behind its agent headers, skill chips, and sidebar rows, consistent
across the overview and the session view. Clicking a small color dot on an agent header
or sidebar skill row cycles that type's color through the palette; assignments persist in
`localStorage` and survive reload. Legibility is the hard constraint: glows sit behind
content, text styling is untouched, and animations respect `prefers-reduced-motion`.

**Prerequisite check:** `public/app.js` must export `renderOverview`,
`createOverviewModel`, `applyOverviewEvent`, and `skillCountsSorted`, and the overview
page must render `.session-card`s and `.skill-row`s. If any is missing, stop and report.

**Affected packages:** `public/app.js`, `public/app.css`, `test/dom-stub.js` (extend:
localStorage stub), `test/glow.test.js` (new), `test/ui-dom.test.js` (extend).
**Frozen:** `server.js`, `lib/`, `public/index.html`, `test/parser.test.js`,
`test/sessions.test.js`, `test/e2e-replay.test.js`, `test/e2e-overview.test.js`,
`test/static.test.js`, `test/overview-ui.test.js` untouched.

**Details:**

- **Palette, decided — 8 CSS custom properties on `:root`** (join the existing token
  block, public/app.css:3-16), chosen to read against `--bg: #0e1116` and to avoid the
  semantic status colors (`--ok` green, `--error` red, `--running` amber stay
  status-only):
  `--glow-0: #5b9dff` (blue), `--glow-1: #c792ea` (violet), `--glow-2: #4ec9a0` (teal),
  `--glow-3: #e3b341` (gold), `--glow-4: #56d4dd` (cyan), `--glow-5: #ff7eb6` (pink),
  `--glow-6: #f0883e` (orange), `--glow-7: #a5d659` (lime).
- **Glow classes, decided:** `.glow-0` … `.glow-7`, each setting **exactly two
  properties and nothing else**:
  `border-color: var(--glow-N)` and
  `box-shadow: 0 0 14px color-mix(in srgb, var(--glow-N) 30%, transparent)`.
  No `color`, no `background`, no font changes — the legibility rule is that removing a
  glow class must never change any text's rendering. (`color-mix` is supported by every
  browser this zero-dependency app targets; no fallback layer.)
- **Assignment, decided — pure exports in `public/app.js`:**
  - `fnv1a32(str)` — the standard 32-bit FNV-1a: start `0x811c9dc5`; per UTF-16 code
    unit `hash ^= code; hash = Math.imul(hash, 0x01000193) >>> 0`. Exported so the test
    can pin it to the published vectors.
  - `glowIndex(kind, name, overrides)` — `kind` is `'agent'` or `'skill'`; returns
    `overrides?.[kind]?.[name]` when it is an integer 0–7, else
    `fnv1a32(`${kind}:${name}`) % 8`.
  - `loadGlowOverrides(storage)` / `saveGlowOverrides(storage, overrides)` — key
    `'vcc.glowOverrides'`, JSON shape `{agent:{[name]:idx}, skill:{[name]:idx}}`.
    `load` returns `{agent:{}, skill:{}}` on missing key, unparsable JSON, wrong shape,
    or a throwing storage (localStorage can throw in private modes) — never throws.
    Both take the storage object as a parameter; only the DOM wiring passes the real
    `window.localStorage`.
- **What glows, decided:**
  - Session view: each `.agent-header` gets the glow for `kind:'agent'`,
    `name = agentType` for subagents and `name = 'main'` for the main column (applied in
    `ensureColumn`/`updateColumnHeader`, public/app.js:563-634).
  - Skill chips (`.chip-skill`, built in `buildToolChip`, public/app.js:486-512) get the
    glow for `kind:'skill'`, `name = input.skill` (the same string `summarizeInput`
    shows). **`patchToolChip` (public/app.js:514-518) overwrites `className` wholesale
    on every `tool_end` — it must re-apply the chip's glow class too (route it through
    `applyGlow`), or every skill chip loses its glow the moment its tool completes.**
    Remove the two `border-color`-only rule blocks `.chip-skill` (public/app.css:386-388)
    and `.chip-agent` (public/app.css:394-396) in favor of glow classes — **keep** the
    label-color rules `.chip-skill .chip-label` (390-392) and `.chip-agent .chip-label`
    (398-400) untouched.
  - Overview sidebar `.skill-row`s get their skill's glow class plus a `.glow-swatch`
    dot filled with the glow color (`background: var(--glow-N)` on the swatch only —
    the swatch is chrome, not text).
  - Session cards do **not** use the palette (they represent sessions, not types); the
    existing `.live-badge` remains the live indicator. Do not invent a per-session glow.
- **Re-render on change without attribute selectors** (the DOM stub's `querySelectorAll`
  supports only `#id`/`.class`/tag — test/dom-stub.js:135-143): each view keeps a
  registry `Map<'kind:name', Set<node>>` populated wherever a glow class is applied, via
  a shared helper `applyGlow(registry, node, kind, name, overrides)` that strips any
  existing `glow-*` class and adds the current one. **Strip by parsing the `className`
  string** (`node.className.split(/\s+/).filter(c => !c.startsWith('glow-'))` then
  reassign) — do NOT iterate `classList`: the stub's `classList` has no iteration API
  (test/dom-stub.js:89-102), so `Array.from(node.classList)` silently yields `[]` there
  and a classList-based strip would no-op under test while appearing to work. The cycle
  handler updates every registered node for that key. Registries are per-mounted-view
  state, torn down with the view.
- **The cycle control, decided:** a small `<button type="button" class="glow-dot"
  aria-label="Change color">` rendered (a) in each agent header's status row (next to
  the existing `agent-dot`) and (b) at the start of each sidebar `.skill-row`. Click:
  `stopPropagation()` (headers toggle collapse on click — public/app.js:602-604), set
  `override = (glowIndex(kind, name, overrides) + 1) % 8`, `saveGlowOverrides`,
  re-apply via the registry. The dot's own swatch color updates too. No settings panel,
  no reset-all button, no color picker — cycling through 8 is the whole interaction.
- **Overrides are read once per view mount** (`loadGlowOverrides(window.localStorage)`)
  and held in the view's state; both views read the same key, so a change made in one
  view shows in the other after navigation (no cross-view live sync — that is
  deliberate, not an oversight).
- **Motion, decided:** add one media block to `public/app.css`:
  `@media (prefers-reduced-motion: reduce)` disabling the `pulse` animation
  (public/app.css:125-128) on `.live-badge`, `.agent-dot-running`, and
  `.chip.status-running .chip-dot` (`animation: none`). Glows themselves are static —
  no animated shadows anywhere.
- Scope creep, named: no arbitrary color input (Phase 3 if ever); no per-session or
  per-tool (non-skill) glows; no theme export/import; no styling pass beyond the glow
  system and the reduced-motion block; no server or `lib/` edits; no new npm anything.

**Testing:**

- `test/dom-stub.js`, two additive extensions (existing tests must not need changes):
  - A Map-backed `localStorage` (`getItem`/`setItem`/`removeItem`/`clear`) on the
    `window` object `installDomStub` builds (test/dom-stub.js:241-344), exposed on the
    returned handles and reset per install.
  - **Event bubbling in `StubNode.dispatchEvent`** (test/dom-stub.js:126-129): after
    invoking the target's listeners, walk the `parentNode` chain invoking each
    ancestor's listeners for the same type, stopping when a handler has called
    `eventObj.stopPropagation()` (give the event object a real `stopPropagation` method
    setting an internal flag; keep supporting caller-supplied `eventObj`s). Without
    bubbling, "clicking the glow dot must not collapse the column" passes trivially even
    when `stopPropagation` was never called — the stub currently never delivers child
    clicks to parent listeners at all. Existing tests survive this because the code
    paths they click already call `stopPropagation` where it matters
    (public/app.js:606-609).
- `test/glow.test.js` (pure) — claims to prove:
  - `fnv1a32('') === 0x811c9dc5` and `fnv1a32('a') === 0xe40c292c` (the published
    FNV-1a test vectors — pins the exact algorithm, not just stability).
  - `glowIndex` is deterministic (same inputs, same result), always in 0–7, and
    `'agent'` vs `'skill'` of the same name are independently keyed (assert the two
    calls consult different hash inputs by checking an override on one kind does not
    affect the other).
  - An override wins over the hash; cycling from 7 wraps to 0.
  - `loadGlowOverrides`: roundtrips what `saveGlowOverrides` wrote through a stub
    storage object; returns the empty shape on missing key, on garbage JSON, and on a
    storage whose `getItem` throws — never raises.
- `test/ui-dom.test.js` (extend):
  - Mount the session view, feed an `agent_spawn` (agentType `'Explore'`) and a `Skill`
    `tool_start` (`input.skill:'dataviz'`); assert the subagent's `.agent-header` and
    the skill chip each carry exactly one `glow-N` class, and the class matches
    `glowIndex` for that name with empty overrides. Then apply the matching `tool_end`
    and assert the chip **still** carries its glow class (pins the `patchToolChip`
    re-apply — without it the glow vanishes on completion).
  - Dispatch `click` on the agent header's `.glow-dot`; assert the header carries the
    advanced class ((old + 1) mod 8) and **exactly one** `glow-N` class (exclusivity
    after cycling, not just after mount — parse `className`, don't just
    `classList.contains` the new one), the stub localStorage now contains the override
    under `'vcc.glowOverrides'`, and the column did NOT toggle its collapsed state.
    With the stub's new bubbling this genuinely proves `stopPropagation`; as a positive
    control, dispatch `click` on the header itself and assert the column DOES toggle
    (proves the bubbling path is live, so the negative assertion means something).
  - Destroy and remount the view with the same stub storage; assert the header renders
    with the overridden class (persistence through the real load path, not a shared
    in-memory variable).
- `node --check public/app.js` still passes. All other existing tests pass unmodified —
  any expectation change outside `test/ui-dom.test.js` additions is a red flag.

**Invariants:** each `.glow-0`…`.glow-7` rule is exactly four lines — selector,
`border-color`, `box-shadow`, `}` — so the mechanical check is
`grep -A3 -E '^\.glow-[0-7] \{' public/app.css`: every emitted block must end in `}` on
its third context line, proving no smuggled third declaration. (`.glow-swatch` and
`.glow-dot` are chrome, not glow rules — they are exempt and deliberately excluded by
the `[0-7]` in the pattern.) No
`text-shadow` anywhere; label/text color rules for chips unchanged. Event vocabulary,
server, `lib/`, wire shapes untouched. Zero external URLs in `public/`. `package.json`
unchanged. Reducers (`applyEvent`, `applyOverviewEvent`) unchanged — theming is entirely
a rendering concern.

**Guardrails (mandatory):**
- Run `timeout 60 node --test; echo "exit:$?"` and require `exit:0` before finishing.
- You MUST load the app in a browser against real sessions and confirm: agent headers
  and skill chips glow in distinct colors; the same skill shows the same color on the
  overview sidebar and in a session's chips; clicking a glow dot cycles the color
  everywhere that type appears in the current view; reloading the page keeps the chosen
  colors; text remains clearly readable on every glowing element. If a browser is
  unavailable in this environment, state exactly that and what `test/ui-dom.test.js`
  covered instead.
- If the DOM stub cannot express something this prompt requires, extend the stub in
  `test/dom-stub.js` — do not weaken the test to fit the stub, and do not add jsdom.
- If the codebase contradicts anything stated above, stop and report the discrepancy
  instead of improvising a workaround.
- Do not commit or push unless explicitly asked.
