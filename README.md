# visualize-claude-code

A live visualizer for [Claude Code](https://claude.com/claude-code) sessions. It reads the
transcript files Claude Code already writes under `~/.claude/projects/` and renders, in your
browser, what every session is doing right now — no plugins, no hooks, no changes to Claude
Code itself.

**Zero dependencies.** Plain Node.js built-ins and hand-written HTML/CSS/JS. There is no
`npm install` and no build step.

![Overview dashboard](docs/images/overview.png)

![Session flow board](docs/images/session.png)

## Features

- **Overview dashboard** (`/`): stat tiles for live sessions, running subagents, and live
  token usage, a grid of session cards (live ones show their current tool activity), and a
  sidebar counting skill usage by name — all streaming live over SSE. A session with a tool
  stuck running past 2 minutes (almost always a permission prompt) gets a "NEEDS INPUT"
  badge; opt in via the topbar's bell toggle to also get a browser notification the moment a
  session first needs you.
- **Session flow board** (click any card): one column per agent (main agent plus every
  spawned subagent), a chronological timeline of tool/skill chips per column, and SVG edges
  linking each subagent to the `Agent` tool call that spawned it.
- **Detail pane**: click any tool chip, prompt, or agent header to see its exact input and
  output, verbatim.
- **Glow theming**: every agent type and skill name gets its own color, consistent across
  views. Click a color dot (on an agent header or a sidebar skill row) to cycle it through
  the 8-color palette; choices persist in `localStorage`.

## Requirements

- Node.js **>= 22** (this machine runs v25). Nothing else.
- Claude Code writing transcripts to `~/.claude/projects/` (the default).

## Run it

```sh
make start          # serves http://localhost:3000
# or
node server.js
```

Then open **http://localhost:3000**. Start (or continue) a Claude Code session in any
terminal and watch its card go `LIVE` — click it for the flow board.

Configuration is via environment variables only:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port (`make start PORT=4000`) |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Where to read transcripts from |
| `VISUALIZER_STATE_FILE` | `~/.claude/visualize-claude-code.state.json` | Where `ensure-server`/autostart record the running server's port and pid |
| `VISUALIZER_IDLE_MS` | `1800000` (30 min) | How long a `node server.js` process may sit idle (no live sessions, no connected clients) before it shuts itself down; `0` disables the idle reaper |

The server binds `127.0.0.1` only — your transcripts are never reachable from the network.

## Autostart (optional)

```sh
make install-autostart     # opt in
make uninstall-autostart   # fully reverse it
```

`make install-autostart` does two things, both fully reversed by
`make uninstall-autostart`:

- Registers a `SessionStart` hook in `~/.claude/settings.json` that runs
  `scripts/ensure-server.js` at the start of every Claude Code session — the
  visualizer server is started only if one isn't already running, so you never end up
  with duplicates.
- Installs a personal `/visualize` skill into `~/.claude/skills/visualize/`, so typing
  `/visualize` (or just asking to see your sessions) in any Claude Code session answers
  with the dashboard URL, starting the server first if needed — and links straight to the
  current project's flow board when a matching session is found.

Both edits are surgical — the installer only ever touches the hook/skill it owns, never
anything else already in your settings or skills directory. The autostarted server also
shuts itself down after 30 idle minutes (no live sessions, no connected clients) — see
`VISUALIZER_IDLE_MS` in the table above.

If you'd rather not touch `~/.claude/settings.json` at all, `make ensure` (or `node
scripts/ensure-server.js`) gives you the same start-or-find-and-print-the-URL behavior on
demand from a shell alias or script.

The running server's identity (port and pid) is recorded in a small state file — see
`VISUALIZER_STATE_FILE` in the table above.

Check on it or shut it down with `make status` (prints the URL and pid, or `not running`)
and `make stop` (safely stops the recorded server, verifying its identity first).

## Test it

```sh
make test           # full suite: 128 tests, must exit cleanly
make check          # syntax-gate public/app.js only
```

The suite runs entirely against checked-in fixtures (`test/fixtures/`) — it never reads your
real transcripts. Four flagship e2e tests are the project's load-bearing guarantees and must
stay green forever:

- `e2e: appended transcript lines reach the SSE stream within 2s` (`test/e2e-replay.test.js`)
- `e2e: overview stream aggregates live sessions and delivers appended events within 2s`
  (`test/e2e-overview.test.js`)
- `e2e: ensure-server is idempotent — repeated and concurrent runs yield one server and one URL`
  (`test/e2e-autostart.test.js`)
- `e2e: an idle server reaps itself — exits on its own and removes its state file`
  (`test/e2e-autostart.test.js`)

## How it works

```
~/.claude/projects/<slug>/<sessionId>.jsonl          main transcript (JSONL)
~/.claude/projects/<slug>/<sessionId>/subagents/     one transcript + meta per subagent
        │
        ▼  500ms polling tailer (lib/tailer.js) — offsets only move forward
lib/parser.js   normalizes lines into a frozen event vocabulary:
                session_title · prompt · assistant_text · tool_start · tool_end · agent_spawn
        │
        ▼
server.js       GET /api/sessions   session index (JSON)
                GET /api/stream     one session's events (SSE: replay, then live tail)
                GET /api/overview   all live sessions' events + session-list snapshots (SSE)
        │
        ▼
public/app.js   pure reducers build in-memory models; the DOM layer patches incrementally
```

Design rules the code holds itself to: transcript-derived strings only ever reach the DOM
via `textContent` (transcripts are untrusted text); the parser does no I/O; the server
validates every path parameter and resolves static paths inside `public/` only; a session
is "live" when its transcript changed in the last 30 seconds.

See `CONVENTIONS.md` for the full anchored conventions document.
