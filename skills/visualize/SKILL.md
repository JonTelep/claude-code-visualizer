---
name: visualize
description: Show the visualize-claude-code dashboard URL for viewing live Claude Code sessions, starting the local visualizer server first if it is not already running. Use when the user wants to see, view, or visualize their Claude Code sessions or asks for the visualizer/dashboard URL.
---

Run this command with the Bash tool:

    node __REPO_DIR__/scripts/ensure-server.js --cwd "$PWD"

It is idempotent: it starts the visualizer server only if one is not already
running, and prints the dashboard URL on stdout either way. When the current
project has a matching session, the printed URL links directly to that
session's flow board instead of the plain dashboard.

- On exit 0: present the printed URL to the user as a clickable link and tell
  them the overview dashboard shows all live sessions.
- On non-zero exit: report the stderr output verbatim; do not retry more than
  once and do not try to start server.js by hand.
