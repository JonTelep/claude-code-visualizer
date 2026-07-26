# visualize-claude-code — Conventions (extracted 2026-07-15, HEAD 49c82d7 + uncommitted working-tree changes)

> Snapshot note: the working tree carries uncommitted changes on top of `49c82d7`
> (collapsed-by-default agent columns, per-agent `firstTs`/`lastTs`/`runningTools`
> in the model, duration/count status rows — `git diff --stat`: `public/app.css`,
> `public/app.js`, `test/ui-dom.test.js`, +293 lines). All anchors below are
> against the **working tree**, which is the baseline for future work.

## Commands

- Full suite: `node --test` (package.json:7). 38 tests, all passing as of extraction
  (`node --test` run 2026-07-15). Node on this machine: v25.2.1 (≥22 required —
  docs/prompts/FABLE-PROMPTS-1.md:222).
- E2E runs are timeout-sensitive: the flagship test requires the process to exit on
  its own; use `timeout 60 node --test; echo "exit:$?"` and require `exit:0`
  (docs/prompts/FABLE-PROMPTS-1.md:368-370). Exit 124 means leaked handles — a hard
  failure, not an inconclusive result.
- Run the app: `node server.js` (package.json:6) — listens on
  `127.0.0.1:${PORT ?? 3005}` (server.js:211, server.js:229), reading
  `CLAUDE_PROJECTS_DIR || ~/.claude/projects` (server.js:212).
- Syntax gate for the frontend: `node --check public/app.js`, spawned inside the
  suite (test/static.test.js:76).
- No Makefile, no CI workflows, no linter, no formatter, no codegen rituals exist.

## Hard invariants

- **Zero npm dependencies, no build step.** `package.json` has no
  `dependencies`/`devDependencies` keys and must never gain them; scripts stay
  exactly `start`/`test` (package.json:5-8; docs/prompts/FABLE-PROMPTS-1.md:16-18).
  Enforced by review convention only — an added dependency is an automatic reject.
- **`lib/parser.js` performs no I/O** — never touches fs, `~/.claude`, or the
  network (lib/parser.js:3-5). Enforced by convention + the module imports nothing.
- **Server binds `127.0.0.1` only** (server.js:229) — it reads private transcripts;
  no CORS headers anywhere. Violation exposes transcripts to the network.
- **Path traversal is dead on arrival.** Stream params validated against
  `/^[A-Za-z0-9._-]+$/` plus a `..` check (server.js:19, server.js:30-32); static
  paths resolve-then-contain (server.js:50-63). Enforced by the permanent test
  `rejects path traversal in stream params and static paths`
  (test/e2e-replay.test.js:241).
- **The flagship test must stay green forever:**
  `e2e: appended transcript lines reach the SSE stream within 2s`
  (test/e2e-replay.test.js:98) — appended transcript lines and new
  `subagents/agent-*.{jsonl,meta.json}` pairs reach the SSE stream in <2 s, with no
  duplicate events and clean teardown (`activeStreams()` drains to 0).
- **The normalized event vocabulary is frozen** — exactly `session_title`,
  `prompt`, `assistant_text`, `tool_start`, `tool_end`, `agent_spawn`, with the
  field shapes emitted by lib/parser.js:92-227 and locked by test/parser.test.js.
  Skill invocations are ordinary `tool_start` events with `name:"Skill"` and
  `input.skill` — the parser never special-cases them
  (docs/prompts/FABLE-PROMPTS-1.md:166-168); only the UI does
  (public/app.js:395-398).
- **Transcript-derived strings hit the DOM only via
  `textContent`/`createTextNode`** — `innerHTML` with event-derived data is
  forbidden; static chrome may use literal strings (public/app.js:415-417,
  docs/prompts/FABLE-PROMPTS-1.md:455-458).
- **No external resources in `public/`** — the page works fully offline. Enforced
  by the permanent test `static: no external URLs in public/`
  (test/static.test.js:62).
- **Tailing is polling, never `fs.watch`** (lib/tailer.js:3-7), offsets only move
  forward (lib/tailer.js:72-78, carry buffer at lib/tailer.js:83-85), timers are
  never `.unref()`ed (docs/prompts/FABLE-PROMPTS-1.md:290-293). One tailer per SSE
  connection; no shared fan-out hub (docs/prompts/FABLE-PROMPTS-1.md:316-318).
- **`public/app.js`'s module body never touches `document`/`window` at import
  time** — all DOM wiring happens inside exported functions, called from
  index.html's bootstrap (public/app.js:4-8, public/index.html:12-15). Violation
  breaks every Node-side UI test.
- Every "never throws" contract is load-bearing: `parseLine` (lib/parser.js:16-25),
  `listSessions` (lib/sessions.js:123-131), the tailer's poll tick
  (lib/tailer.js:143-151), `normalizeToolResultContent` (lib/parser.js:37-59).

## Boundaries

- Dependency direction: `server.js` → `lib/sessions.js` + `lib/tailer.js`
  (server.js:12-13); `lib/tailer.js` → `lib/parser.js` (lib/tailer.js:12);
  `lib/sessions.js` deliberately does NOT import the parser (lib/sessions.js:3-5);
  `lib/parser.js` imports nothing.
- `public/app.js` imports nothing and talks to the server only via
  `GET /api/sessions` (public/app.js:1020) and `GET /api/stream?slug=…&session=…`
  SSE (public/app.js:1049-1050). Server routes: server.js:186-201.
- Tests import `startServer` directly (test/e2e-replay.test.js, via
  `import { startServer } from '../server.js'`); they never shell out to
  `node server.js`.

## Testing idioms & gotchas

- `node:test` + `node:assert`, flat `test('name', …)` calls, no suites.
- Fixtures: `test/fixtures/sample-project/` mirrors the real
  `~/.claude/projects/` layout exactly (slug dir → `<sessionId>.jsonl` +
  `<sessionId>/subagents/agent-*.{jsonl,meta.json}`); fixture session id
  `aaaa1111-2222-3333-4444-555566667777`, slug `-home-user-demo`, subagent
  `deadbeef01`, spawn link `toolu_fixture_agent_1`. Never copy real transcript
  lines into the repo (private data).
- E2E pattern: copy the fixture project into `fs.mkdtemp`, `startServer({port:0,
  projectsDir: tmp})`, drive SSE with plain `http.get`, append lines to the tmp
  transcript to test liveness (test/e2e-replay.test.js:98-239). Note: copying
  resets mtimes to now, so copied sessions are `live:true` for 30 s.
- UI tests run under plain Node against the hand-written DOM stub
  (test/dom-stub.js): `installDomStub()` installs `document`, `window` (hash
  routing + listeners), counting `setInterval`/`clearInterval` wrappers, a
  counting `fetch` stub, `StubEventSource` (test-controlled `.emit/.triggerOpen/
  .triggerError`, counted open/close), and a synchronous `requestAnimationFrame`
  (test/dom-stub.js:241-344). `restore()` must be called after each test.
  - The stub's `getBoundingClientRect` always returns a zero rect
    (test/dom-stub.js:131-133); rendering code must no-op on zero rects
    (public/app.js:746-749).
  - The stub has **no `localStorage`, no `style` object on nodes, no
    `dispatchEvent` bubbling** — style assertions must go through classes, and
    anything new the UI touches must first be added to the stub.
  - Selector support is `#id`, `.class` (compound `.a.b` ok), and tag name only
    (test/dom-stub.js:135-143).
- Leak-proofing is mechanized: tests assert every interval created was cleared and
  every EventSource opened was closed across navigation
  (test/ui-dom.test.js, `navigating picker -> session -> picker …`).
- "Live" means `mtimeMs` within the last 30 s (lib/sessions.js:11,
  lib/sessions.js:179). Title extraction reads at most the first 256 KiB
  (lib/sessions.js:10).
- Session-view poll cadences: tailer 500 ms (lib/tailer.js:14), picker refresh 5 s
  (public/app.js:1036), SSE keepalive comment 15 s (server.js:20), duration tick
  1 s (public/app.js:719-725).

## Seams (extension points)

- **`summarizeInput(name, input)`** (public/app.js:22-46): the per-tool one-line
  summary rule table. Add a `case` to summarize a new tool.
- **`TOOL_ACCENTS`** (public/app.js:395-398): per-tool chip accent
  (`Skill` → `⚡ `/`chip-skill`, `Agent` → `⇢ `/`chip-agent`). Add an entry to
  accent a new tool; CSS classes in public/app.css:387-400.
- **`applyEvent(model, event)` reducer + change descriptors** (public/app.js:102-184):
  returns `{kind:'title'|'item'|'patch'|'spawn', …}` so the DOM layer patches one
  node per event; `handleEvent` dispatches on it (public/app.js:921-966). New event
  handling goes here, never in the DOM layer directly.
- **`mountSessionView(container)`** (public/app.js:656) returns
  `{model, handleEvent, setTitle, setStatus, destroy, redrawEdges}` — the
  session-view controller contract.
- **CSS theme tokens** (public/app.css:3-16): all colors are custom properties on
  `:root` (`--bg`, `--panel`, `--panel-2`, `--border`, `--text`, `--text-dim`,
  `--accent`, `--accent-skill`, `--accent-agent`, `--ok`, `--error`, `--running`).
- **Routes** (server.js:186-201): add an `/api/*` route in `requestListener`
  before the catch-all 404. Static content types: `CONTENT_TYPES`
  (server.js:22-28).
- **Hash routing** (public/app.js:272-290, 1066-1076): `#/` = picker,
  `#/s/<slug>/<sessionId>` = session view; `parseHash`/`sessionHash` are exported
  and unit-tested.
- **`getDetail(model, key)`** (public/app.js:306-336): detail-pane key scheme —
  toolUseId → tool, agentId → agent, uuid → prompt/assistant_text.

## Vocabulary

- **session** — one transcript (`<sessionId>.jsonl`); **slug** — the project
  directory name (cwd with `/` and `.` → `-`); **live** — mtime < 30 s.
- **agent / subagent** — a column on the board; **source** — `'main'` or the
  agentId string on every event; **main agent** — the root column.
- **events** — the normalized wire protocol (never "messages"); **items** — the
  per-agent model entries (`prompt`/`assistant_text`/`tool`).
- **chip** — one tool row; **column** — one agent's timeline; **board** — the
  horizontal flex container; **edges** — the SVG spawn curves; **picker** — the
  session list page; **detail pane** — the right-side inspector.
- **tailer** — the per-session polling reader; **replay** — the initial
  from-byte-0 pass (same code path as live tailing); **flagship test** — a
  phase's thesis-enforcing test.

## Discrepancies found

- Working tree vs HEAD: `public/app.css`, `public/app.js`, `test/ui-dom.test.js`
  are uncommitted (+293 lines: collapsed columns, durations, `runningTools`).
  Tests pass on the working tree. Anything building on `runningTools`
  (public/app.js:79) or `agentElapsedMs` (public/app.js:237) depends on this
  uncommitted state — commit it before building on it.
- No other declared-vs-actual contradictions found; FABLE-PROMPTS-1.md's declared
  invariants all match the code as anchored above.
