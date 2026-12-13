# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

Bao Manager is a password-manager-like web UI for OpenBao **KV secrets engines
only** (v2 is the main target, v1 has basic support). It runs in Docker and
will later be deployed to Kubernetes, where `BAO_ADDR` and `BAO_TOKEN` come
from a Secret. All code, UI text and docs are in **English**.

## Layout

- `app/main.py`: FastAPI backend. Holds the token and proxies a narrow set of
  KV operations to OpenBao over httpx. It also serves the static frontend.
- `app/static/index.html`, `app.js`, `style.css`: plain JS single-page app.
  No framework and no build step.
- `app/static/vendor/highlight/`: vendored highlight.js 11.12.0 with extra
  languages and a light/dark `theme.css`. Do not edit these files. To upgrade,
  download a new `@highlightjs/cdn-assets` tarball and check its npm integrity.
- `Dockerfile`: python:3.13-slim, non-root UID 10001, port 8080.
- `docker-compose.yml`: the `bao-manager` service, plus a `dev` profile with an
  OpenBao dev server (`openbao`) and a seeding job (`openbao-init`).

## Requirements and conventions

- **Only the KV engine.** Mounts can be listed, never created or tuned.
- **The token never reaches the browser.** Read it in the backend only
  (`BAO_TOKEN`, or `BAO_TOKEN_FILE`, which is re-read on each request).
- **Token renewal:** `token_renew_loop()` in `main.py` renews the token when less
  than half of its TTL is left; `POST /api/token/renew` does it on demand. Use
  `_full_ttl()` for the full TTL: a period set on a token role is missing from
  the lookup response, so `creation_ttl` is the fallback. To test, create a dev
  token role with `token_period=40s` and set `BAO_TOKEN_RENEW_INTERVAL=5`.
- **Search** (`/api/search`) covers folder, secret and key names, **never
  values** (the user's decision). The in-memory index gets key names from the KV
  v2 `subkeys` endpoint, so values never leave OpenBao. Every write route must
  call `index_touch()`. Without `subkeys` permission, and on KV v1, only paths
  are searched.
- **Every action has a CLI equivalent** (`bao kv …`), shown in a modal with a
  copy button. The builders live in the `cli` object in `app.js`. When you add
  a feature, add its CLI command there.
- **`-b64` keys** (case-insensitive suffix) hold base64 values:
  - the read command ends in `| base64 -d`
  - the update command is `cat FILE | base64 -w0 | bao kv patch … key-b64=-`
  - the UI can decode them, and the editor can take plain text that is
    encoded on save
- Patches use a JSON merge patch (`PATCH …/data/…`, content type
  `application/merge-patch+json`) with `cas` set to the version being edited.
  A `null` value removes a key. KV v1 is read, merged and written back.
- Create uses `cas=0`. A CAS failure is mapped to HTTP 409.
- Mounts are auto-discovered through `sys/internal/ui/mounts`, falling back to
  `sys/mounts` (the real token has no access to `sys/mounts`). `BAO_KV_MOUNTS`
  is only an optional allow-list. Leave it unset for auto-discovery.
- Frontend URLs must stay **relative** (`api/...`, `static/...`) so the app
  works under an ingress sub-path.
- CSP is strict (`script-src 'self'; style-src 'self'`): no inline scripts and
  no `style="…"` attributes in HTML. In JS, `el(..., {style: "..."})` sets
  `element.style.cssText`, which the CSP allows.
- Build DOM with the `el()` helper and text nodes, never with `innerHTML` and
  secret data. The one exception is `codeEl()`, which assigns highlight.js
  output (highlight.js escapes its input). Use `setChildren()` rather than `replaceChildren()` when a child
  may be `null`.
- Syntax highlighting: `guessLang(key, text)` checks the file name or extension
  in the key (after stripping `-b64`), then PEM/JSON/shebang, then
  `hljs.highlightAuto` over `AUTO_LANGS` (relevance ≥ 6). Short single-line
  values stay plain. The per-key override lives in `state.syntax`. CLI blocks
  are always highlighted as bash.
- Editor value fields are highlighting editors (`.code-editor`): a textarea
  with transparent text above a highlighted `pre.code-hl`. Both layers must
  keep the same box, font and wrapping CSS, or the caret drifts away from the
  text. Each row has a "Syntax" override (`r.lang`). Raw base64 (a `-b64` key
  without "plain text") is not highlighted.
- Editor textareas: `rows=3` minimum, auto-grown by `autosize()`. In
  `rowEl()`, call `sync()` (autosize + repaint the highlighting) after setting
  `.value` from code.
- Values are masked by default. Diff values stay hidden until "Show values" is
  ticked.

## Testing

- The user's local `.env` points to the **real** instance, and the compose file
  publishes the app on host port 7777. To test against the dev server, override
  in the shell, which wins over `.env`:
  `BAO_ADDR=http://openbao:8200 BAO_TOKEN=root BAO_KV_MOUNTS= docker compose --profile dev up -d --build`.
  Afterwards, run `docker compose up -d bao-manager` to restore the user's
  configuration.
- Dev stack: `docker compose --profile dev up -d --build`. The dev OpenBao root token is `root`. Re-seed with
  `docker compose --profile dev down -v && … up`.
- API smoke tests: curl against `/api/...` (see the API table in README.md).
- The dev seed includes `common/samples/code` (yaml, bash, powershell, json, and
  a `-b64` script) for checking the highlighting.
- UI tests: Playwright in Docker. The `mcr.microsoft.com/playwright/python:latest`
  image ships browsers for Playwright 1.46, so run
  `pip install playwright==1.46.0` inside it, and use `--network host`.
- JS syntax check: `docker run --rm -v $PWD/app/static:/s:ro node:22-alpine node --check /s/app.js`
- **Real instance:** `https://bao.home.vincze.work`, KV mount `common`. The
  token file is `/home/vinyo/.bao-jvincze-token`. Never print the token.
  **Only run read operations against the real instance.** Test every write
  against the dev server.

## Not done yet

- Kubernetes manifests (planned: Deployment, Service, Ingress, Secret
  holding `BAO_TOKEN`).
- Editing custom metadata and `max_versions`.
