# Bao Manager

A small, password-manager-like web UI for the **KV secrets engine** of
[OpenBao](https://openbao.org). It replaces the built-in OpenBao web UI for
day-to-day secret handling:

- List the KV engines visible to the token (v1 and v2) and browse their folders.
- **Search** folder, secret and key names in the whole engine. Values are never
  searched.
- Read, **create**, **patch** and **delete** secrets.
- **Move** keys to another secret, new or existing, also in another engine. Moving
  all keys moves the whole secret (without its version history). Existing keys are
  overwritten only if you ask for it.
- Values are masked by default. Each value has **Show**, **Copy** and **CLI** buttons.
- **CLI equivalents** for every action (`bao kv get …`, `bao kv patch …`,
  `bao kv delete …`), each with a copy button.
- Keys ending in **`-b64`** are treated as base64. The UI can decode them, and
  the CLI command ends in `| base64 -d`. The editor lets you type plain text
  that is encoded on save. Update commands read from a file:
  `cat value.txt | base64 -w0 | bao kv patch … key-b64=-`.
- **Syntax highlighting** for values and CLI commands: Bash, PowerShell, YAML,
  JSON, XML/HTML, INI/TOML, Properties/.env, Dockerfile, Nginx, Apache, Python,
  JavaScript/TypeScript, SQL/PostgreSQL, Go, Java, C#, PHP, Ruby, Rust, Lua,
  Markdown, CSS, Makefile and Diff. The language comes from the key's file
  extension (`docker-compose.yaml`, `setup.ps1`, `backup.sh-b64` …) or is
  detected from the content. A "Syntax" selector under each value overrides it.
  Short single-line values, such as passwords, are not highlighted.
- Value fields in the editor start three lines high and grow as you type or
  paste.
- **Versions** (KV v2): list, view, restore, soft delete, undelete and destroy.
- **Diff** between any two versions, per key with a line diff. Values stay
  hidden until you turn on "Show values". `-b64` values are decoded first.
- The editor has a random password generator and can load a value from a file.
- The app renews its own OpenBao token automatically, or on demand with a button.
- **Installable (PWA)** on desktop and mobile, also behind an authenticating
  proxy. Secrets are never stored on the device, see
  [Installing as an app](#installing-as-an-app-pwa).
- Edits are saved with check-and-set, so a concurrent change is never
  silently overwritten.

The browser never sees the OpenBao token. The backend reads it from the
environment and exposes only a narrow set of KV operations.

> **Security note:** anyone who can reach the web UI has the permissions of the
> configured token. Do not expose it publicly. Put it behind an authenticating
> proxy (for example [oauth2-proxy or NetBird](#behind-an-authenticating-proxy)), or at least enable the
> built-in basic auth (`APP_BASIC_AUTH_USER` / `APP_BASIC_AUTH_PASSWORD`).
> Give the token a policy that covers only the KV mounts it needs.

## Configuration

All settings are environment variables.

| Variable | Required | Default | Description |
|---|---|---|---|
| `BAO_ADDR` | yes | `http://127.0.0.1:8200` | OpenBao address used by the backend |
| `BAO_TOKEN` | yes* | – | OpenBao token |
| `BAO_TOKEN_FILE` | yes* | – | Read the token from this file instead (re-read on each request, so a rotated Secret is picked up) |
| `CLI_BAO_ADDR` | no | `BAO_ADDR` | Address shown in the CLI hints (`export BAO_ADDR=…`). Use it when the backend reaches OpenBao through an internal service name |
| `BAO_KV_MOUNTS` | no | auto-discover | Comma-separated allow-list of KV mounts, e.g. `common`. **Leave it unset to discover every KV engine the token can see automatically.** Also a fallback if the token cannot list mounts at all |
| `BAO_NAMESPACE` | no | – | OpenBao namespace |
| `BAO_CACERT` | no | system CAs | CA bundle for TLS verification |
| `BAO_SKIP_VERIFY` | no | `false` | Disable TLS verification (testing only) |
| `BAO_TOKEN_RENEW` | no | `true` | Renew the token automatically, see [Token renewal](#token-renewal) |
| `BAO_TOKEN_RENEW_INTERVAL` | no | `3600` | Maximum seconds between two token checks |
| `SEARCH_INDEX_TTL` | no | `300` | Age in seconds after which a search refreshes its index in the background |
| `BAO_TIMEOUT` | no | `10` | Request timeout in seconds |
| `APP_BASIC_AUTH_USER` / `APP_BASIC_AUTH_PASSWORD` | no | – | Turns on HTTP basic auth for the UI and API. `/healthz` and `/readyz` stay open |
| `LOG_LEVEL` | no | `INFO` | Python log level |

\* Set either `BAO_TOKEN` or `BAO_TOKEN_FILE`.

KV mounts are discovered automatically through `sys/internal/ui/mounts`, which
every token can read and which lists the mounts the token has access to. If that
fails, the app tries `sys/mounts`.

## Creating a long-lived token

Use a **periodic** token: it never reaches a maximum TTL as long as it is
renewed within its period, and the app renews it automatically. Run these steps
once with an admin token. The example covers a KV v2 mount called `common`;
repeat the `path` blocks for other mounts.

**1. Create a policy** with only the capabilities the app needs:

```bash
bao policy write bao-manager - <<'EOF'
path "common/data/*"     { capabilities = ["create", "read", "update", "patch", "delete"] }
path "common/metadata/*" { capabilities = ["read", "list", "delete"] }
path "common/subkeys/*"  { capabilities = ["read"] }
path "common/delete/*"   { capabilities = ["update"] }
path "common/undelete/*" { capabilities = ["update"] }
path "common/destroy/*"  { capabilities = ["update"] }
EOF
```

**2. Create a token role:**

```bash
bao write auth/token/roles/bao-manager \
    allowed_policies=bao-manager \
    orphan=true \
    renewable=true \
    token_period=720h
```

- `orphan=true`: the token does not die with the admin token that created it.
- `token_period=720h`: every renewal sets the TTL back to 30 days.
- The `default` policy is added automatically. It is needed because it allows
  `lookup-self` and `renew-self`.

**3. Create the token** (`umask 077` keeps the file private to you):

```bash
(umask 077; bao token create -role=bao-manager -display-name=bao-manager \
    -field=token > bao-manager.token)
```

**4. Check it:**

```bash
BAO_TOKEN=$(cat bao-manager.token) bao token lookup
```

Expect `renewable true`, `orphan true`, `explicit_max_ttl 0s` and a
`creation_ttl` of `720h`. A period that comes from a role is not listed in the
output.

**5. Give it to the app** as `BAO_TOKEN` in `.env`, or in Kubernetes as a Secret:

```bash
kubectl create secret generic bao-manager --from-file=BAO_TOKEN=bao-manager.token
```

Then delete `bao-manager.token`. To revoke the token later, use the accessor
shown by `bao token lookup`: `bao token revoke -accessor <accessor>`.

### Token renewal

- **Automatic:** the backend checks its token at startup and then at least every
  `BAO_TOKEN_RENEW_INTERVAL` seconds. It renews the token once less than half of
  its TTL is left (with a 720h period: about every 15 days). Failed checks are
  logged and retried within a minute. Set `BAO_TOKEN_RENEW=false` to turn it off.
- **Manual:** the **Renew token** button in the top bar renews it immediately.
  Click the token name next to it for the expiry, policies, last renewal, last
  error and the CLI equivalent (`bao token renew`).

Renewal keeps the same token, so `.env` or the Secret does not change. If the app
is stopped for longer than the remaining TTL, the token expires and cannot be
renewed: create a new one with step 3. A token without a period can only be
renewed up to its maximum TTL.

## Running

### Local test with a throw-away OpenBao dev server

```bash
docker compose --profile dev up --build
# UI:      http://localhost:7777
# OpenBao: http://localhost:8200 (root token: root)
```

The `openbao-init` service creates a `common` (KV v2) and a `legacy` (KV v1)
engine with sample secrets, including a `-b64` key and several versions.
`docker compose --profile dev down -v` removes everything.

The UI port is set under `ports` in `docker-compose.yml`. To make the CLI hints point to
the published dev port, set `CLI_BAO_ADDR=http://localhost:8200`.

### Against a real OpenBao

```bash
cat > .env <<EOF
BAO_ADDR=https://bao.example.com
BAO_TOKEN=$(cat ~/.bao-token)
EOF
docker compose up --build bao-manager
```

### Plain Docker

```bash
docker build -t bao-manager .
docker run --rm -p 8080:8080 \
  -e BAO_ADDR=https://bao.example.com \
  -e BAO_TOKEN="$(cat ~/.bao-token)" \
  bao-manager
```

### Without Docker (development)

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
BAO_ADDR=http://localhost:8200 BAO_TOKEN=root uvicorn app.main:app --reload --port 8080
```

## Installing as an app (PWA)

Open the UI over **HTTPS** (or on `localhost`) and install it:

- **Chrome / Edge:** the install icon in the address bar, or menu → *Install*.
- **Android (Chrome):** menu → *Add to Home screen* → *Install*.
- **iPhone / iPad (Safari):** Share → *Add to Home Screen*.

Over plain HTTP the UI works as before, but browsers do not offer the
installation.

**There is no offline access to secrets, on purpose.** The service worker
(`sw.js`) caches nothing: no API response, page or asset. It only shows an
"unreachable" page, which retries by itself, when the server does not answer.
A new app version is therefore active at the next start, with nothing to clear.

To regenerate the icons, edit and run `scripts/make_icons.py`.

## Behind an authenticating proxy

The app needs no setting for this. When the proxy's session expires, a bar
with **Sign in again** appears; after the login you are back at the same secret.
To keep unsaved edits, use **Sign in in a new window**, then return and save.

Two paths are worth exempting from authentication: `/static/` (frontend code,
manifest and icons) and `/sw.js`. They contain no secrets. Without the
exemption the app still works and installs on Chromium browsers, but devices
that fetch the icon without cookies (iOS) may show a generic one. **Never exempt
`/` or `/api/`.** The app itself must be reachable only through the proxy.

### oauth2-proxy

```bash
oauth2-proxy \
  --upstream=http://bao-manager:8080 \
  --skip-auth-route='GET=^/(sw\.js|static/.*)$' \
  --cookie-secure=true --cookie-samesite=lax \
  …   # provider, client ID/secret, cookie secret, allowed e-mails or groups
```

- Expired API calls get a `401` instead of a redirect, because the frontend sends
  `Accept: application/json`. `--api-route` is not needed.
- With `auth_request` (Nginx) or forward auth (Traefik), make the exemption in
  the ingress instead. If the ingress redirects expired API calls to the login
  page, the app recognises that too.
- Set `--cookie-expire` and `--cookie-refresh` to choose how long the installed
  app stays signed in.
- Limit access with `--allowed-group`, `--authenticated-emails-file` or similar:
  every user who gets in has the permissions of the OpenBao token.

### NetBird reverse proxy

1. Create an HTTP service with a target for `/` that points to port `8080` of
   the app, and turn on SSO (or password / PIN) authentication.
2. Optional, for the icons: add a second target with the path `/static/` and the
   same destination. Under *Optional Settings*, set *Access* to
   *Bypass authentication* and turn on *Preserve Full Path*, so that the app still
   receives `/static/…`. This needs NetBird proxy 0.81 or newer; older proxies
   ignore the bypass.

NetBird sessions last 24 hours, so expect to sign in once a day. With
*NetBird-Only* access there is no login page, but the device must be connected
to NetBird; otherwise the app shows its "unreachable" page. See the NetBird docs on
[authentication](https://docs.netbird.io/manage/reverse-proxy/authentication).

## Kubernetes notes

Manifests are not included yet. The image is ready for them:

- Runs as non-root UID `10001` and listens on port `8080`. It needs no
  writable filesystem, so `readOnlyRootFilesystem: true` works.
- Liveness probe: `GET /healthz`. Readiness probe: `GET /readyz` (checks that
  OpenBao is reachable).
- Put the token in a Secret and pass it with `env.valueFrom.secretKeyRef`
  (`BAO_TOKEN`), or mount it as a file and set `BAO_TOKEN_FILE`.
- All frontend URLs are relative, so the app also works under an ingress
  sub-path, as long as the prefix is stripped. This includes the PWA.
- The PWA needs HTTPS, so terminate TLS at the Ingress.

## UI tips

- `/` focuses the search box. It filters the current folder and lists matches
  from all folders below it, see [Search](#search).
- The URL hash (`#/common/apps/web/db`) holds the current mount and path, so
  you can bookmark or share links.
- **Restore** (in Versions, or when viewing an old version) writes a new
  version with the old data. CLI equivalent: `bao kv rollback`.
- **Delete** offers either a soft delete of the latest version (it can be
  undeleted) or a permanent delete of all versions and metadata.

## Search

The search is case-insensitive. With several words, all of them must match: for
example `web password` finds the key `password` in secrets under `apps/web/`.
Clicking a key opens its secret and marks the key; the value stays masked.

The backend keeps an in-memory index of secret paths and key names. Key names
come from the KV v2 `subkeys` endpoint, which returns no values. The index is
built on the first search and updated after every change made in the app.
Changes made elsewhere show up once the index is older than `SEARCH_INDEX_TTL`
(the first search after that still answers from the old index), or immediately
with the ⟳ button.

- The policy needs `read` on `<mount>/subkeys/*`. Without it, only folder and
  secret names are searched, and the UI says so.
- KV v1 has no `subkeys` endpoint, so key names are not searchable there.
- Building the index takes one request per folder and one per secret.

## Third-party code

`app/static/vendor/highlight/` holds [highlight.js](https://highlightjs.org)
11.12.0 (BSD-3-Clause, see `LICENSE` there), from the npm package
`@highlightjs/cdn-assets`: the common bundle, extra languages (powershell,
dockerfile, nginx, apache, properties, pgsql) and the github / github-dark
themes merged into `theme.css`. It is served locally, so no CDN is needed and
the CSP stays `'self'`.

## API (used by the frontend)

| Method | Path | Description |
|---|---|---|
| GET | `/api/config` | CLI address, namespace |
| GET | `/api/token` | Token display name, policies, expiry, renewal status |
| POST | `/api/token/renew` | Renew the app's token now |
| GET | `/api/mounts` | KV mounts and their versions |
| GET | `/api/list?mount=&path=` | List a folder |
| GET | `/api/secret?mount=&path=[&version=]` | Read a secret |
| GET | `/api/metadata?mount=&path=` | KV v2 metadata and versions |
| GET | `/api/search?mount=&q=[&folder=&limit=&refresh=true]` | Search folder, secret and key names |
| POST | `/api/secret` `{mount,path,data}` | Create; fails with 409 if the secret exists |
| PATCH | `/api/secret` `{mount,path,data,cas}` | JSON merge patch; a `null` value removes the key |
| POST | `/api/move` `{mount,path,keys,cas,to_mount,to_path,overwrite}` | Move keys to another secret; fails with 409 if a key exists there and `overwrite` is not `true` |
| DELETE | `/api/secret?mount=&path=&mode=latest\|versions\|destroy\|all[&versions=1,2]` | Delete |
| POST | `/api/undelete` `{mount,path,versions}` | Undelete versions |
