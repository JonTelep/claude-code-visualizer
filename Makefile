# visualize-claude-code — zero-dependency Node app; no build step, no npm install.
# Requires Node >= 22 (uses node:test, ESM, and fetch/WebSocket built-ins).

PORT ?= 3005

.DEFAULT_GOAL := help

.PHONY: help start ensure status stop install-autostart uninstall-autostart test check clean

## help: list available targets
help:
	@grep -E '^## ' $(MAKEFILE_LIST) | sed 's/^## //' | awk -F': ' '{printf "  \033[1m%-22s\033[0m %s\n", $$1, $$2}'

## start: run the visualizer server (http://localhost:$(PORT))
start:
	PORT=$(PORT) node server.js

## ensure: start-or-find the one running visualizer server, print its URL
ensure:
	node scripts/ensure-server.js

## status: show whether the visualizer server is running, and where
status:
	node scripts/server-ctl.js status

## stop: stop the recorded visualizer server, if any (safe, identity-checked)
stop:
	node scripts/server-ctl.js stop

## install-autostart: register a SessionStart hook that runs ensure-server.js
install-autostart:
	node scripts/install-autostart.js

## uninstall-autostart: remove the SessionStart hook registered above
uninstall-autostart:
	node scripts/install-autostart.js --uninstall

## test: run the full test suite (128 tests; must exit cleanly, no leaked handles)
test:
	timeout 60 node --test

## check: syntax-gate the frontend without running the suite
check:
	node --check public/app.js

## clean: nothing is generated; here for muscle memory
clean:
	@echo "nothing to clean — no build artifacts in this project"
