# visualize-claude-code — zero-dependency Node app; no build step, no npm install.
# Requires Node >= 22 (uses node:test, ESM, and fetch/WebSocket built-ins).

PORT ?= 3000

.PHONY: start ensure install-autostart uninstall-autostart test check clean

## start: run the visualizer server (http://localhost:$(PORT))
start:
	PORT=$(PORT) node server.js

## ensure: start-or-find the one running visualizer server, print its URL
ensure:
	node scripts/ensure-server.js

## install-autostart: register a SessionStart hook that runs ensure-server.js
install-autostart:
	node scripts/install-autostart.js

## uninstall-autostart: remove the SessionStart hook registered above
uninstall-autostart:
	node scripts/install-autostart.js --uninstall

## test: run the full test suite (93 tests; must exit cleanly, no leaked handles)
test:
	timeout 60 node --test

## check: syntax-gate the frontend without running the suite
check:
	node --check public/app.js

## clean: nothing is generated; here for muscle memory
clean:
	@echo "nothing to clean — no build artifacts in this project"
