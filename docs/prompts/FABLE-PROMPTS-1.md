# FABLE-PROMPTS-1.md — Live Claude Code session visualizer, Phase 1 (greenfield)

A series of standalone implementation prompts for `visualize-claude-code`, designed to be
handed one at a time to a Claude agent for implementation, with each result reviewed before
the next prompt runs. This is Phase 1 of the project: a zero-dependency Node.js web app on
`localhost:3000` that lists Claude Code sessions from `~/.claude/projects/`, lets the user
pick one, and renders a live-updating flow chart of the main agent, the subagents it spawns,
and every tool/skill each one uses.

**The non-negotiable outcome of this phase:** with `CLAUDE_PROJECTS_DIR` pointed at a
fixture directory, appending transcript lines to a session's `.jsonl` file (and dropping a
new `subagents/agent-*.jsonl` + `.meta.json` pair) causes the corresponding normalized graph
events — `tool_start`, `tool_end`, `agent_spawn` — to arrive on the app's SSE stream within
2 seconds. Prompt 2 enforces this permanently with the flagship test
`test/e2e-replay.test.js` (`e2e: appended transcript lines reach the SSE stream within 2s`),
run by `node --test`. The whole app is plain HTML/CSS/JS + Node built-ins: **zero npm
dependencies, no build step** — `package.json` must never gain a `dependencies` or
`devDependencies` key in this phase.

**Scope guard — this phase deliberately does NOT do:** any npm package, bundler, or
framework (no express, no ws, no React, no D3 — Node built-ins and hand-written DOM/SVG
only); no database or persistence; no auth; no token/cost analytics; no cross-session
dashboards or search; no editing/resuming sessions; no pretty-rendering of file diffs. Deep
input/output inspection in Phase 1 is limited to the raw JSON detail pane of Prompt 4;
richer rendering (diff views, markdown, filtering) belongs to a future Phase 2 series.

**How to use:** paste one prompt (the full section between `---` separators) into a fresh
session with cwd `/home/telep/Projects/visualize-claude-code`. Prompts assume the ones
before them have landed — run them in order. Each prompt is self-contained: it references
only artifacts that exist in the repo by the time it runs. If a referenced file or export
does not exist, that signals a prerequisite session did not land — stop and report rather
than improvise.

**Review loop:** after each prompt lands, review the diff for correctness, test honesty (do
the tests actually exercise the claim? could they pass with the feature broken?), and scope
creep — especially any new npm dependency, which is an automatic reject. Loop fixes back to
the same agent until the prompt's acceptance criteria pass, then move on.

**Sequencing:** 1 → 2 → 3 → 4 strictly. Nothing is parallelizable — each prompt consumes
the previous prompt's artifacts.

**Human checkpoint recommended:** Prompt 3 (the UI). Its acceptance is partly visual and
cannot be fully mechanized: after it lands, run `node server.js`, open
`http://localhost:3000` in a browser, select the session for a *live* Claude Code run, and
confirm the flow chart updates while the session works. Also consider running Prompt 2 in
plan mode first — it owns the wire protocol and the flagship test, the largest blast radius
in the series.

---

## Prompt 1: Transcript parser — `lib/parser.js`, fixtures, and unit tests

**Goal:** A pure, dependency-free parser module that turns raw Claude Code transcript JSONL
lines into a stream of normalized graph events, plus a checked-in fixture set and unit
tests proving it. **No server, no HTTP, no UI in this prompt** — this prompt only builds
and proves the data layer. The normalized event vocabulary defined here is the wire
protocol for the whole app; later work renders it, so get the shapes exactly as specified.

**Affected packages:** `package.json` (new), `lib/parser.js` (new),
`test/parser.test.js` (new), `test/fixtures/` (new). The repo is otherwise empty except
`docs/prompts/` — touch nothing there.

**STEP 0 — verify the transcript schema against reality before writing code.** The schema
below was captured from real transcripts (Claude Code v2.1.170–v2.1.202) on this machine.
Confirm it still holds: pick the most recently modified `*.jsonl` directly under any
`~/.claude/projects/<slug>/` directory, read its first ~20 lines and a few
`grep '"type":"assistant"'` lines, and check the field names used below (`parentUuid`,
`isSidechain`, `uuid`, `timestamp`, `sessionId`, `message.content`, tool_use blocks
`{type,id,name,input}`, tool_result blocks `{tool_use_id,type,content,is_error}`). Also
verify one `subagents/` directory exists somewhere
(`find ~/.claude/projects -maxdepth 3 -name subagents | head -1`) and that its
`agent-*.meta.json` contains `{agentType, description, toolUseId}`. Additionally, sample
`tool_result.content` *array* shapes: run
`grep -l '"type":"image"' ~/.claude/projects/*/*.jsonl | head -3` — image blocks DO occur
inside tool_result content arrays in real sessions (verified during authoring), which is
why the normalization rule below refuses to assume `.text` exists. Report whether you
found any. If any field name contradicts this prompt, **stop and report the discrepancy —
do not silently adapt the schema**.

**Details:**

- **On-disk layout (verified during authoring; treat as ground truth once STEP 0
  confirms):**
  - `~/.claude/projects/<slug>/<sessionId>.jsonl` — main transcript, one JSON object per
    line. `<slug>` is the session's cwd with `/` and `.` replaced by `-` (e.g.
    `-home-telep-Projects-visualize-claude-code`).
  - `~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl` — one transcript
    per spawned subagent, same line format, with `"isSidechain":true` and an `agentId`
    field on entries.
  - `~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.meta.json` — exactly
    `{"agentType": "...", "description": "...", "toolUseId": "toolu_..."}`. The `toolUseId`
    equals the `id` of the `tool_use` content block (with `"name":"Agent"` or
    `"name":"Task"`) in the parent transcript that spawned this subagent. This is the only
    parent↔child link — the parser must exploit it and nothing else.
  - Line `type` values observed in real files: `user`, `assistant`, `system`, `mode`,
    `permission-mode`, `ai-title`, `last-prompt`, `file-history-snapshot`, `attachment`,
    `summary`. The parser must consume `user`, `assistant`, and `ai-title`
    (`{"type":"ai-title","aiTitle":"...","sessionId":"..."}`), and **silently ignore every
    other type, including types it has never seen** — new Claude Code versions add types,
    and an unknown type must never throw or emit an event.
  - `user` and `assistant` entries carry top-level `parentUuid`, `isSidechain`, `uuid`,
    `timestamp` (ISO 8601), `sessionId`, `cwd`, `version`, and `message`. An assistant
    `message.content` is an array of blocks: `{"type":"text","text":...}`,
    `{"type":"thinking",...}`, `{"type":"tool_use","id":"toolu_...","name":"Bash","input":{...}}`.
    A user entry's `message.content` is EITHER a plain string (a typed prompt) OR an array
    that may contain `{"type":"tool_result","tool_use_id":"toolu_...","content":...,"is_error":...}`
    blocks and/or `{"type":"text",...}` blocks. `tool_result.content` is either a string or
    an array of blocks that is **usually** `{"type":"text","text":...}` but can contain
    other block types — `{"type":"image",...}` occurs in real sessions (screenshots pasted
    into tool results). `is_error` may be absent (treat absent as `false`).

- **Module format:** create `package.json` with exactly
  `{"name":"visualize-claude-code","private":true,"type":"module","scripts":{"start":"node server.js","test":"node --test"}}`
  — ESM throughout the repo, no `dependencies` key ever. `lib/parser.js` imports nothing
  but (optionally) `node:` built-ins.

- **Public API of `lib/parser.js` — exactly two exports, shapes are law:**
  - `parseLine(rawLine)` → the parsed entry object, or `null` for blank lines and lines
    that fail `JSON.parse`. **Never throws.** (Tailing code elsewhere will only feed it
    whole lines, but a truncated line mid-write must degrade to `null`, not an exception.)
  - `class SessionGraph` with:
    - `constructor(sessionId)`
    - `applyEntry(source, entry)` → array of zero or more normalized events (often empty —
      e.g. for ignored types). `source` is `{kind:'main'}` or `{kind:'agent', agentId}`.
    - `registerAgent({agentId, agentType, description, toolUseId})` → array containing one
      `agent_spawn` event (or empty array if this agentId was already registered —
      re-registration must be idempotent, because the tailer will re-scan the subagents
      directory).
    - `snapshot()` → `{sessionId, title, events}` where `events` is every event emitted so
      far in emission order. This is what a server will replay to a newly connected client.
  - The graph is **append-only and single-pass**: `applyEntry` must not re-read or mutate
    previously emitted events. If a `tool_result` arrives for an unknown `tool_use_id`
    (possible when a client-side tool errored before its `tool_use` was logged, or when
    tailing starts mid-file), emit the `tool_end` anyway with `name:null` — do not drop it
    and do not throw.

- **Normalized event vocabulary (the wire protocol — field names frozen here):** every
  event is a flat JSON object with `type`, `source` (`"main"` or the agentId string), and
  `ts` (the entry's `timestamp`, or `null` where the source line has none).
  - `{type:'session_title', source, ts, title}` — from `ai-title` lines (`ts:null`).
  - `{type:'prompt', source, ts, uuid, text}` — a user entry whose `message.content` is a
    string, or an array containing text blocks and **no** tool_result blocks. `text` is the
    string or the concatenated text blocks. Entries whose content is only tool_results are
    NOT prompts.
  - `{type:'assistant_text', source, ts, uuid, text}` — concatenation of all `text` blocks
    of an assistant entry, only emitted when non-empty. Thinking blocks are ignored
    entirely in Phase 1.
  - `{type:'tool_start', source, ts, uuid, toolUseId, name, input}` — one per `tool_use`
    block, in block order. `input` is the raw input object, passed through whole (Prompt 4
    displays it verbatim; do not truncate or summarize it here).
  - `{type:'tool_end', source, ts, toolUseId, name, isError, result}` — one per
    `tool_result` block. `name` is looked up from the matching `tool_start` (or `null`,
    see above). `result` is the tool_result `content` normalized to a single string via a
    private helper with these exact rules: a string passes through; in an array, each
    `{"type":"text"}` block contributes its `text`, and **every non-text block (image or
    any unknown type) contributes the placeholder `[<type> block]` — never assume `.text`
    exists on a block**; any other content shape is `JSON.stringify`ed. The helper never
    throws. `isError` is `true` only when `is_error === true`.
  - `{type:'agent_spawn', source:'main', ts:null, agentId, agentType, description,
    parentToolUseId}` — from `registerAgent`, with `parentToolUseId` = the meta file's
    `toolUseId`. The UI joins this to the `tool_start` with the same `toolUseId` to draw
    the edge; the parser itself does NOT need that tool_start to exist yet (subagent files
    can appear before their spawn line has been read — emit anyway).
  - Do not invent additional event types, and do not emit events for `system`, `mode`,
    `attachment`, `file-history-snapshot`, thinking blocks, or unknown types. Skill
    invocations need **no special event** — they are ordinary `tool_start` events with
    `name:"Skill"` and `input.skill`/`input.args`; the UI special-cases them, the parser
    must not.

- **Fixtures — `test/fixtures/sample-project/` mirroring the real layout exactly:**
  `-home-user-demo/aaaa1111-2222-3333-4444-555566667777.jsonl` (main transcript, ~15
  hand-written lines covering: an `ai-title` line, a string-content user prompt, an
  assistant entry with one text block + two tool_use blocks (`Bash` and `Skill` with
  `input:{skill:"fable-prompts",args:"..."}`), the matching tool_result entries — **the
  Bash tool_result has `is_error:true` and its `content` is an array mixing one text block
  and one `{"type":"image",...}` block; the Skill tool_result has `is_error` absent and
  string content** (this pins which chip errors and forces the non-text-block path) — an
  assistant `tool_use` with `name:"Agent"` and
  `id:"toolu_fixture_agent_1"`, a `file-history-snapshot` line and a `mode` line that must
  be ignored, and one deliberately truncated garbage line `{"type":"assist` that must parse
  to `null`), plus
  `-home-user-demo/aaaa1111-2222-3333-4444-555566667777/subagents/agent-deadbeef01.jsonl`
  (a user prompt + an assistant tool_use + its tool_result, all with `"isSidechain":true`)
  and `agent-deadbeef01.meta.json` with `toolUseId:"toolu_fixture_agent_1"`. Build the
  fixture lines by hand to match the schema above — do NOT copy lines out of
  `~/.claude/projects` into the repo (they contain private data). Keep every line's field
  set faithful to the real shape: top-level `uuid`, `timestamp`, `sessionId`, `isSidechain`
  included.

**Testing:** claims to prove in `test/parser.test.js`, using `node:test` + `node:assert`
and driving the parser with the fixture files read from disk (this doubles as a fixture
validity check):

- Feeding every main-fixture line through `parseLine` + `applyEntry({kind:'main'}, …)`
  yields events in this exact type order: `session_title`, `prompt`, `assistant_text`,
  `tool_start`(Bash), `tool_start`(Skill), `tool_end`, `tool_end`, `tool_start`(Agent) —
  assert the full ordered list of `type`+`name` pairs, not just counts.
- The garbage line parses to `null`; the `mode` and `file-history-snapshot` lines produce
  zero events; a line with a never-seen type (construct `{"type":"totally-new-type"}`
  inline) produces zero events and no throw.
- The Bash tool_result yields `tool_end.isError === true` and its `result` string contains
  the text block's text AND the literal placeholder `[image block]` (proves non-text
  blocks are handled, not assumed to have `.text`); the Skill tool_result yields
  `isError === false`; each `tool_end.name` matches its `tool_start`'s name (proves the id
  join, not just presence).
- `tool_start` for the Skill call carries `input.skill === "fable-prompts"` untruncated.
- `registerAgent` from the fixture meta emits `agent_spawn` with
  `parentToolUseId === "toolu_fixture_agent_1"`; calling it a second time with the same
  agentId emits nothing (idempotence).
- Subagent fixture lines applied with `{kind:'agent', agentId:'deadbeef01'}` emit events
  with `source === 'deadbeef01'`.
- A `tool_result` fed with no prior matching `tool_use` (construct inline) still emits a
  `tool_end` with `name:null` — no throw, no drop.
- `snapshot().events` length equals the total number of events returned across all calls
  (replay completeness).

**Invariants:** `package.json` has no `dependencies`/`devDependencies`. `lib/parser.js`
performs no I/O — it never touches `fs`, `~/.claude`, or the network (file reading happens
only in tests and, later, the server). No files outside the four affected paths.

**Guardrails (mandatory):**
- Run `node --test` and make it pass before finishing (Node ≥ 22; this machine has v25).
- STEP 0 is not optional: your summary must state which real transcript file you checked
  and confirm the schema matched. If you could not read any real transcript, say so
  explicitly — do not claim the schema was verified.
- Do not copy any content from `~/.claude/projects` into the repo.
- If the codebase or the real transcript format contradicts anything stated above, stop
  and report the discrepancy instead of improvising a workaround.
- Do not commit or push unless explicitly asked.

---

## Prompt 2: Server — session index, SSE live stream, and the flagship replay test

**Goal:** A zero-dependency Node HTTP server (`server.js`) that (a) lists every Claude Code
session under the projects directory, (b) streams a chosen session's normalized events over
SSE — full replay first, then live tail as the transcript grows and subagents appear — and
(c) serves static files from `public/`. This prompt also writes the series' flagship test.
No frontend yet: `public/` may contain only a placeholder `index.html` ("visualizer UI
lands next") so the static route is exercisable.

**Prerequisite check:** `lib/parser.js` must exist and export `parseLine` and
`SessionGraph` with the semantics its unit tests in `test/parser.test.js` lock down, and
`test/fixtures/sample-project/` must exist. If any of these is missing, a prerequisite
session did not land — stop and report; do not reimplement parsing inline.

**Affected packages:** `server.js` (new), `lib/tailer.js` (new), `lib/sessions.js` (new),
`public/index.html` (new, placeholder), `test/e2e-replay.test.js` (new),
`test/sessions.test.js` (new). `lib/parser.js` and `test/parser.test.js` are **frozen** —
if the server seems to need a parser change, stop and report instead.

**Details:**

- **Configuration:** projects dir = `process.env.CLAUDE_PROJECTS_DIR ||
  path.join(os.homedir(), '.claude', 'projects')`; port = `Number(process.env.PORT ?? 3000)`.
  Structure `server.js` as `export function startServer({port, projectsDir})` returning a
  `Promise<{server, port, activeStreams}>` (with `port:0` supported — read the real port
  from `server.address().port`; `activeStreams()` returns the number of SSE connections
  whose tailers are currently running — increment on stream open, decrement inside the
  same cleanup path that calls the tailer's `stop()`, so the counter is a truthful proxy
  for "everything was torn down"), plus a run-directly block
  (`if (process.argv[1] === fileURLToPath(import.meta.url))`) that calls it with the env
  defaults and logs `listening on http://localhost:<port>`. Tests import `startServer`;
  they never shell out to `node server.js`.

- **`lib/sessions.js` — `export async function listSessions(projectsDir)`:** scan each
  `<slug>/` directory for `*.jsonl` files directly inside it (subagent files live one level
  deeper and must NOT be listed as sessions). For each, return
  `{projectSlug, sessionId (filename minus .jsonl), title, cwd, mtimeMs, sizeBytes, live}`
  sorted by `mtimeMs` descending. `live` = `mtimeMs` within the last 30 seconds. **Title
  extraction reads at most the first 256 KiB of the file** (sessions reach many MB; the
  listing endpoint must stay cheap): within that window, title = the LAST `ai-title` line's
  `aiTitle` if any, else the first `prompt`-shaped user entry's text truncated to 80 chars,
  else the sessionId; `cwd` = the first entry that has a `cwd` field, else derived from the
  slug. A file that is empty, unreadable, or all-garbage still gets listed with fallback
  title — `listSessions` must never throw because one file is bad.

- **HTTP routes (hand-rolled on `node:http` — no framework, no router dep):**
  - `GET /api/sessions` → `200`, `application/json`, the `listSessions` array. Computed
    fresh per request — no caching layer in this phase.
  - `GET /api/stream?slug=<slug>&session=<id>` → SSE (`Content-Type: text/event-stream`,
    `Cache-Control: no-cache`, and call `res.flushHeaders()` before the first event —
    do not rely on the first `res.write` to flush them). **Validate both params against
    `/^[A-Za-z0-9._-]+$/` and additionally reject any containing `..`; on failure or on a
    nonexistent transcript, respond `404` JSON — never interpolate unvalidated input into a
    path** (this endpoint reads files by user-supplied name; traversal must be dead on
    arrival). On success: replay `snapshot().events`, then live events, each as one SSE
    frame `data: <JSON.stringify(event)>\n\n`. Send a `: keepalive\n\n` comment every 15 s.
    On client disconnect (`req`/`res` close), stop the tailer and `clearInterval`/
    `clearTimeout` every timer — **`.unref()` is forbidden on the keepalive and poll
    timers** (it makes the process exit while stale timers keep firing into a closed
    socket, which fakes out the cleanup checks below). The flagship test's process must
    exit cleanly without `--forceExit`-style hacks.
  - Any other `/api/*` → `404` JSON. Everything else: serve from `public/` with
    path-traversal-safe resolution (resolve, then verify the result is inside `public/`),
    `/` → `index.html`, correct `Content-Type` for `.html/.css/.js/.svg/.json`, `404`
    otherwise.
  - **CORS: none. Bind to `127.0.0.1`** — this app reads the user's private transcripts;
    it must not be reachable from the network.

- **`lib/tailer.js` — polling tailer, the deliberate design choice:** `fs.watch` is
  unreliable across editors/platforms and cannot see *new files* (subagent transcripts
  appear mid-session), so **poll — do not use `fs.watch`**:
  `export function createSessionTailer({projectsDir, slug, sessionId, onEvent})` returning
  `{start(), stop()}`. Every **500 ms**:
  1. `stat` the main `.jsonl`; if it grew, read only the appended byte range, split on
     `\n`, keep the trailing partial line in a carry buffer until its newline arrives
     (never feed partial lines to `parseLine` as if complete), and push each complete line
     through `parseLine` → `graph.applyEntry({kind:'main'}, …)`.
  2. Scan `<slug>/<sessionId>/subagents/` (tolerate the directory not existing) for
     `agent-*.meta.json` not yet registered → `graph.registerAgent(...)`; maintain a
     per-agent offset and tail each `agent-*.jsonl` exactly like the main file with
     `{kind:'agent', agentId}` (agentId = filename between `agent-` and `.jsonl`).
  3. Emit every event via `onEvent`, in order. Initial replay = the same code path with
     offsets starting at 0 (one code path, not a separate "replay" implementation).
  The tailer owns one `SessionGraph`; the server creates one tailer per SSE connection
  (simple and correct beats shared-fanout cleverness at this scale — do NOT build a
  multi-client subscription hub; that is Phase 2 territory if it's ever needed).

- Scope creep, named: no session deletion/rename endpoints, no WebSocket "upgrade for
  efficiency", no gzip, no config file, no HTML templating of the placeholder page. The
  placeholder `index.html` is < 20 lines; Prompt 3 replaces it.

**Testing:**

- `test/sessions.test.js`: against `test/fixtures/sample-project` as `projectsDir`,
  `listSessions` returns exactly one session with `sessionId
  "aaaa1111-2222-3333-4444-555566667777"`, slug `-home-user-demo`, and the title from the
  fixture's `ai-title` line; the subagent jsonl is not listed as a session. An empty temp
  projectsDir returns `[]` without throwing.
- **`test/e2e-replay.test.js` — the flagship test; name the top-level test exactly
  `e2e: appended transcript lines reach the SSE stream within 2s` and comment that it is
  the phase's non-negotiable outcome and must stay green forever.** Procedure: copy
  `test/fixtures/sample-project` into a fresh `fs.mkdtemp` dir; `startServer({port:0,
  projectsDir: tmp})`; open the SSE stream with plain `http.get` (no client libs) and
  parse `data:` frames; assert the replay contains, in order, the fixture's
  `session_title`, `prompt`, both Bash/Skill `tool_start`s, both `tool_end`s, the Agent
  `tool_start`, and the `agent_spawn` with `parentToolUseId:"toolu_fixture_agent_1"`
  (assert on the ordered type/name sequence — a test that only counts events could pass
  with the join broken). THEN, while the stream stays open: append to the tmp main
  transcript a new assistant line containing a `tool_use` (`name:"Read"`,
  `id:"toolu_live_1"`), and create a brand-new
  `subagents/agent-cafe02.meta.json` + `agent-cafe02.jsonl` pair; assert the matching
  `tool_start` and `agent_spawn` events each arrive over the live stream in **under
  2000 ms** of the writes. Then keep the stream open ~1.2 s more (≥2 poll ticks) and
  assert exactly ONE `tool_start` with `toolUseId:"toolu_live_1"` and exactly ONE
  `agent_spawn` for `cafe02` were ever received — this enforces the offsets-only-forward
  invariant; a tailer that re-reads the whole file each tick emits duplicates and must
  fail here. Finally close the stream, poll `activeStreams()` until it reaches 0 (fail
  after 1 s — proves the tailer's `stop()` ran, not merely that the process can exit),
  `server.close()`, and the test process must exit on its own — a hanging process means
  leaked timers and is a failure.
- Path-traversal probe — a permanent automated test, not a one-off curl: add to
  `test/e2e-replay.test.js` a top-level test named exactly
  `rejects path traversal in stream params and static paths` asserting
  `GET /api/stream?slug=..%2F..&session=x` and `GET /../etc/passwd`-style static requests
  return 404 and never read outside the configured roots.
- All Prompt 1 tests still pass unmodified — any change to `test/parser.test.js`
  expectations is a red flag; justify each one (there should be none).

**Invariants:** `lib/parser.js` byte-identical to what Prompt 1 landed. `package.json`
still has no `dependencies`/`devDependencies` (scripts may not change either — `npm test`
stays `node --test`). Server binds `127.0.0.1` only. The tailer never re-reads bytes it
has already consumed (offsets only move forward) and never buffers a whole transcript in
memory after replay.

**Guardrails (mandatory):**
- Run `timeout 60 node --test; echo "exit:$?"` and require `exit:0` before finishing — all
  test files, including Prompt 1's. A timeout kill (exit 124) or truncated run is a hard
  failure meaning leaked handles, not an inconclusive result to gloss over.
- Before touching anything, run `sha256sum lib/parser.js` and record the hash; run it
  again when done and confirm it is unchanged (there is no git history yet to diff
  against — the checksum is the mechanical proof of the frozen-parser invariant). Report
  both values in your summary.
- You MUST actually run the server against the real `~/.claude/projects` once
  (`node server.js`, then `curl -s localhost:3000/api/sessions | head -c 2000` and
  `curl -sN 'localhost:3000/api/stream?slug=<a real slug>&session=<a real id>' | head -20`
  with values taken from the sessions response) and confirm real events stream out.
  Editing server.js without exercising it against real data does not count as done; if the
  environment blocks this, your summary must say so explicitly.
- If `lib/parser.js` is missing an export or behaves differently than described, stop and
  report — do not patch the parser.
- If the codebase contradicts anything stated above, stop and report the discrepancy
  instead of improvising a workaround.
- Do not commit or push unless explicitly asked.

---

## Prompt 3: Frontend — session picker and the live flow chart

**Goal:** Replace the placeholder page with the actual UI: a session picker listing every
session (live ones first, badged), and a session view that renders the normalized SSE
events as a live flow chart — one column per agent, main agent leftmost, each column a
chronological timeline of tool/skill chips, with SVG edges connecting each subagent column
to the `Agent` tool chip that spawned it. Plain hand-written HTML/CSS/JS served by the
existing server; **no external resources of any kind** (no CDN scripts, no Google Fonts,
no fetch to anything but this server) — the page must work fully offline.

**Prerequisite check:** `server.js` must exist and serve `GET /api/sessions` and
`GET /api/stream?slug=…&session=…` (SSE of the normalized events: `session_title`,
`prompt`, `assistant_text`, `tool_start`, `tool_end`, `agent_spawn` — shapes are locked by
`test/parser.test.js` and `test/e2e-replay.test.js`). If the server or either endpoint is
missing, stop and report.

**Affected packages:** `public/index.html` (replace placeholder), `public/app.css` (new),
`public/app.js` (new), `test/static.test.js` (new), `test/dom-stub.js` (new),
`test/ui-dom.test.js` (new). **No server or lib changes** — if the UI seems to need a new
endpoint or event field, stop and report instead.

**Details:**

- **Structure:** one `index.html` shell with two top-level containers (`#picker`,
  `#session`), one stylesheet, one script (`<script type="module" src="/app.js">`). Hash
  routing so refresh and back-button work: `#/` = picker, `#/s/<slug>/<sessionId>` =
  session view; `hashchange` drives which container is visible and (re)connects the
  stream.
- **Picker:** on load and every 5 s while visible, `fetch('/api/sessions')` and render
  rows: title, cwd, relative time ("2m ago" — hand-rolled, no date lib), size, and a
  pulsing green `LIVE` badge when `live:true`. Rows sorted as the API returns them
  (already mtime-desc). Clicking a row navigates to its hash. Re-render must not stack
  intervals — keep exactly one timer, cleared when leaving the picker.
- **Session view — in-memory model first, DOM second:** maintain
  `agents = Map<source, {agentId, agentType, description, parentToolUseId, items:[]}>`
  where `items` are `{kind:'prompt'|'assistant_text'|'tool', ...}` and tool items carry
  `{toolUseId, name, input, status:'running'|'ok'|'error', result}`. Apply each SSE event
  to the model, then update the DOM incrementally (append/patch the affected node only —
  do not re-render the whole board per event; a busy session emits many events per
  second). `tool_start` creates a chip with `status:'running'`; the matching `tool_end`
  (join on `toolUseId`) flips it to `ok`/`error`. A `tool_end` with no matching chip is
  appended as its own completed chip — never dropped.
- **Layout, decided:** a horizontally scrollable flexbox board; each agent is a
  fixed-width (~320 px) column with a header card (main: "Main agent" + session title;
  subagent: `agentType` + `description` from `agent_spawn`) and a vertical list of
  entries. Prompts render as quoted blocks; `assistant_text` as plain paragraphs truncated
  to 3 lines with CSS (`-webkit-line-clamp`); tool chips as a row: status dot, tool name,
  one-line input summary. Input summary rule (decided, not to be improvised): `Bash` →
  `input.command`, `Read`/`Write`/`Edit` → `input.file_path`, `Skill` → `input.skill`,
  `Agent` → `input.description`, anything else → first 80 chars of
  `JSON.stringify(input)`. Skill chips get a distinct accent color and a `⚡` prefix;
  Agent chips a `⇢` prefix.
- **Edges:** one absolutely-positioned full-board `<svg>` overlay, redrawn (cheaply — a
  `requestAnimationFrame`-debounced function) on new `agent_spawn`, on scroll, and on
  resize: for each subagent whose `parentToolUseId` matches a rendered chip, draw a cubic
  Bézier from that chip's right edge to the subagent column header's left edge, using
  `getBoundingClientRect` relative to the board. A subagent whose parent chip hasn't
  arrived yet (possible — spawn can precede the chip during replay races) simply has no
  edge until a redraw finds it; the redraw must therefore re-check all agents, not only
  new ones. When `getBoundingClientRect` returns an all-zero rect (headless/stub
  environments), the redraw must no-op gracefully, never throw.
- **Status header:** session title (updated by `session_title` events), a connection
  indicator driven by the `EventSource` `open`/`error` events ("live" / "reconnecting…" —
  rely on EventSource's built-in auto-reconnect; do not hand-roll reconnection), and a
  "← sessions" link to `#/`. On navigating away, `close()` the EventSource — exactly one
  open stream at any time.
- **Security, non-negotiable:** transcript content is untrusted text (it contains
  arbitrary code, HTML, and prompt content). **Render all transcript-derived strings via
  `textContent`/`createTextNode` — `innerHTML` with any event-derived data is forbidden.**
  Static chrome may use `innerHTML` with literal strings only.
- Scope creep, named: no click-to-expand detail pane (that is the next prompt — leave the
  chips non-expanding), no filtering/search, no dark-mode toggle (pick one dark theme and
  ship it), no virtual scrolling, no canvas/WebGL, no persistence of UI state beyond the
  URL hash.

**Testing:** UI logic must be testable without a real browser. Structure `app.js` so the
pure parts — the model reducer (`applyEvent(model, event)`), the input-summary function,
and the view-mount functions — are exported, and the module body never touches
`document`/`window` at import time (the DOM is wired only from an exported `main()` called
by `index.html`; under Node the import must be side-effect-free).

- `test/static.test.js`: (a) `GET /` on a started server (fixture projectsDir, port 0)
  returns 200 with `text/html` and references `/app.js`; `GET /app.js` and `/app.css`
  return 200 with correct content types; (b) `node --check public/app.js` passes (spawn
  it; syntax gate); (c) feeding the reducer the exact event sequence the flagship test
  asserts yields: two agents in the model, the Bash chip `status:'error'` (the fixture
  pins `is_error:true` on the Bash tool_result), the Skill chip summary `"fable-prompts"`,
  and the subagent linked via `parentToolUseId`; (d) **one assertion per branch of the
  input-summary rule table** — `Bash`, `Read` (stands in for the file-path branch),
  `Skill`, `Agent`, and an unknown tool name hitting the 80-char `JSON.stringify`
  fallback (feed an input that stringifies past 80 chars and assert the cut).
- `test/dom-stub.js` + `test/ui-dom.test.js` — the rendering layer gets mechanical
  verification, not just the manual browser check: hand-write a minimal DOM stub (~100
  lines: `createElement`/`createElementNS`, `appendChild`, `textContent`, `classList`,
  `setAttribute`, `querySelector` by id/class as needed, `getBoundingClientRect` returning
  zeros, plus stub `EventSource` and `fetch` classes/functions that the test controls).
  Install it on `globalThis`, call the exported mount function for the session view, feed
  the fixture event sequence through the real apply-and-render path, and assert on the
  stub tree: two agent columns exist; the expected number of chips with the expected
  status classes (`running`/`ok`/`error`); feeding the same `tool_end` twice does not
  duplicate nodes. Then wrap `setInterval`/`clearInterval` and the stub `EventSource` with
  counters, simulate navigating picker → session → picker via the exported navigation
  handlers, and assert every interval created was cleared and every `EventSource` opened
  was closed (this mechanizes the "exactly one timer / exactly one open stream"
  invariants).

All existing tests pass unmodified.

**Invariants:** `server.js`, `lib/`, `test/parser.test.js`, `test/e2e-replay.test.js`,
`test/sessions.test.js` untouched. Zero external URLs anywhere in `public/` (grep for
`http://` and `https://` in `public/` — only comments may contain them). `package.json`
unchanged.

**Guardrails (mandatory):**
- Run `node --test` and make it pass before finishing.
- You MUST actually run `node server.js` and load `http://localhost:3000` against the real
  `~/.claude/projects`, open at least one real session, and confirm: the board renders
  columns and chips; navigating session → picker → session repeatedly does not accumulate
  network streams (check the browser dev-tools network tab — at most one open `stream`
  request); if a live session is available, chips appear while it runs. Editing the
  frontend without loading it in a browser does not count as done; if you cannot open a
  browser in this environment, state exactly that in your summary and list what was
  verified by `test/ui-dom.test.js` instead.
- If the SSE events observed from the real server differ in shape from this prompt, stop
  and report — do not adapt the UI to an undocumented shape.
- Do not commit or push unless explicitly asked.

---

## Prompt 4: Detail pane — exact input/output on click

**Goal:** Clicking any tool chip or agent column header opens a right-side detail pane
showing the *exact* data for that item: for a tool chip, the full `input` object
(pretty-printed JSON) and the full `result` string plus `isError`; for an agent header,
its `agentType`, `description`, `parentToolUseId`, and its full spawn prompt — which is the
`input.prompt` of the parent `Agent` tool chip, already present in the model. This
completes Phase 1's "see the exact input/output of each one" requirement using data the
events already carry — **no server, parser, or event-shape changes**.

**Prerequisite check:** `public/app.js` must exist and export the model reducer, and the
model's tool items must retain full `input` and `result`. Verify this mechanically, not by
eyeballing: (a) grep the reducer for any `.slice(`/`.substring(`/`substr(` applied to
`input` or `result` on the storage path (summaries may truncate; the stored fields may
not); (b) run a throwaway `node -e` that imports the reducer, applies a `tool_start` whose
`input.command` is a 200 000-char string and its `tool_end` with a 200 000-char `result`,
and asserts both survive in the model at full length. If either check fails, that
contradicts the landed design — stop and report rather than re-plumbing.

**Affected packages:** `public/app.js`, `public/app.css`, `public/index.html` (pane
container), `test/static.test.js` (extend), `test/ui-dom.test.js` (extend). Everything
else frozen — touching `server.js` or `lib/` means the prompt was misunderstood; stop and
report instead.

**Details:**

- **Pane, decided:** a fixed-position right panel (~420 px, full height, its own scroll,
  above the board; `Esc` and a `×` button close it; clicking a different chip re-populates
  it in place). Exactly one pane instance in the DOM, shown/hidden — not created per
  click. Selection is part of UI state, not the model: the reducer stays pure and
  untouched except, if needed, ensuring items are addressable by a stable key. **The key
  scheme, decided:** a tool chip's key is its `toolUseId`; an agent header's key is its
  `agentId`; a prompt or assistant_text item's key is its `uuid`. `getDetail(model, key)`
  determines the kind by which collection contains the key — the DOM layer attaches the
  key as a `data-key` attribute at render time and passes it through unchanged.
- **Content per item kind:** tool chip → header (name, status, `ts`), "Input" section:
  `JSON.stringify(input, null, 2)` in a `<pre>`; "Output" section: the raw `result` string
  in a `<pre>` (label it "error output" and tint red when `isError`); running tools show
  "still running…" in place of output, and the pane must live-update to the result when
  the `tool_end` arrives while open (drive this from the same event-apply path, not a
  timer). Agent header → agentType, description, parentToolUseId, and the spawn prompt in
  a `<pre>` — resolved by searching **the main agent's items only** for the tool item
  whose `toolUseId` equals this agent's `parentToolUseId` (`agent_spawn.source` is always
  `'main'` in the frozen event vocabulary, so the spawning chip can live nowhere else;
  searching all agents would mask join bugs) and reading its `input.prompt`; if no such
  item exists in main's items, show "spawn prompt unavailable" — do not fetch anything.
  Prompt/assistant entries are clickable too and show their full untruncated text.
- **Large payloads:** tool results can be hundreds of KB. Render at most the first 100 000
  characters and append a plain-text notice `… truncated for display (N of M chars)` —
  truncation is a display decision; the model keeps the full string.
- **Security, restated because this pane is where raw transcript data hits the DOM in
  bulk:** all content via `textContent` on `<pre>`/text nodes — `innerHTML` with
  event-derived data remains forbidden.
- Scope creep, named: no syntax highlighting, no markdown rendering, no copy-to-clipboard
  toolbar, no diff view for Edit tools, no linking between panes. All Phase 2.

**Testing:** extend `test/static.test.js` (still browser-free): export the pure selection
helper(s) — at minimum a `getDetail(model, key)` function the DOM layer calls — and prove:

- A tool key returns full untruncated `input` and `result` from the model.
- A tool key for a **running** tool (no `tool_end` applied yet) returns a payload that
  signals the running state (no `result`, `status:'running'`) rather than throwing or
  faking an empty output.
- An agentId key resolves the spawn prompt via the main-items-only join — and build this
  model with a **decoy**: a second subagent whose own `items` contain a tool item with the
  same `toolUseId` as the first agent's `parentToolUseId` but a different `input.prompt`;
  assert the resolved prompt is main's, proving the search is correctly scoped and not
  accidentally right on a one-agent model.
- A prompt/assistant_text `uuid` key returns its full untruncated `text`.
- An unknown key returns null rather than throwing.
- The 100 000-char display truncation is applied by the formatting helper (feed a
  200 000-char string, assert output length and the notice text) while the model retains
  all 200 000 chars.

Extend `test/ui-dom.test.js`: with the DOM stub installed, mount the session view, feed a
`tool_start`, click its chip (dispatch through the exported handler), assert the pane
shows the running state; then apply the matching `tool_end` and assert the pane content
updated in place without a re-click — this mechanizes the live-update requirement.
`node --check public/app.js` still passes. All existing tests pass unmodified.

**Invariants:** `server.js`, `lib/`, all Prompt 1/2 tests untouched and green. Event
vocabulary unchanged. Zero external URLs in `public/`. `package.json` unchanged.

**Guardrails (mandatory):**
- Run `node --test` and make it pass before finishing.
- You MUST load the app in a browser against real sessions, click a Bash chip, a Skill
  chip, and an agent header, and confirm the pane shows real input/output. If a live
  session is available, click a chip while its tool is still running and confirm the pane
  shows "still running…" and then updates in place when the tool finishes, without
  closing and reopening the pane. If a browser is unavailable in this environment, state
  exactly that and what `test/ui-dom.test.js` covered instead.
- If the model in `public/app.js` does not retain the data this pane needs, stop and
  report the gap — do not silently extend the wire protocol.
- Do not commit or push unless explicitly asked.
