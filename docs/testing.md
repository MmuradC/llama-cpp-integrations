# Tests

The Python suites need no network, no checkout and no npm:

```bash
python3 -I tests/test_installer.py
python3 -I tests/test_overlay.py
.venv/bin/python -m unittest tests.test_guard -v   # in the backend venv
```

To also verify the overlay against a pristine checkout:

```bash
LLAMA_BASE_TREE=/tmp/llama-base python3 -I tests/test_overlay.py
```

Backend tests run inside the venv (they drive the ASGI app with an in-memory
transport and an isolated `PANEL_CONFIG_DIR`):

```bash
/path/to/llama.cpp/panel/backend/.venv/bin/python -m unittest tests.test_backend -v
```

The Playwright suites in `tests/e2e/` render the built UI against a running
llama-server. They read the built UI (`ui/apps/chat/dist` after `install.py --build-ui`), seed only IndexedDB, and abort
every non-GET request to the panel and model endpoints, so they never write
real data or run inference:

```bash
npm i -g playwright        # or npm i playwright in any directory
DIST=/path/to/llama.cpp/ui/apps/chat/dist \
ORIGIN=http://127.0.0.1:8080 \
  node tests/e2e/check-sidebar.mjs
```

`PLAYWRIGHT=/path/to/playwright/index.mjs` and `CHROME=/path/to/chrome` override
the module and browser binary. `check-mobile.mjs` and `check-incognito.mjs`
run the same way.

The newer checks (`check-two-devices.mjs`,
`check-client-tools.mjs`, `check-commands.mjs`) are different: they do run inference
(a few short prompts to the model the UI has selected) and write chats, so they must
be pointed at a throwaway panel backend (`PANEL_CONFIG_DIR=<tmp> PANEL_PORT=9099`),
never at a real one. Each file's header says how, and a fresh panel is needed per run.
`check-plan-stale.mjs` and `check-side-sections.mjs` fake the model inside the browser, so
nothing runs inference, but they too need a throwaway panel; `check-side-sections.mjs`
also takes `STATIC_DIST=<dir>` to test a build made with `LLAMA_UI_OUT_DIR=<dir>` before
it is deployed.

The panel's backend unit files run in the same venv:

```bash
PANEL_STATE_DIR=$(mktemp -d) panel/backend/.venv/bin/python panel/tests/sync-backend-unit.py
panel/backend/.venv/bin/python panel/tests/relay-collect-unit.py
panel/backend/.venv/bin/python panel/tests/memory-unit.py
```

and the UI unit tests (including the agentic-loop tests) run with vitest inside a
`ui/apps/chat` that has the overlay applied: `npx vitest run --project unit`.
