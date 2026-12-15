/* Bao Manager frontend - plain JS, no build step. */
"use strict";

// --------------------------------------------------------------------------
// State
// --------------------------------------------------------------------------
const state = {
  config: { cli_addr: "" },
  mounts: [],
  mount: null,
  kvVersion: 2,
  folder: "",          // current folder, "" or ends with "/"
  keys: [],
  selected: null,      // full secret path within mount
  focusKey: null,      // key to point out in the secret view (from a search hit)
  tab: "data",
  viewVersion: null,   // null = latest
  secret: null,        // {data, metadata}
  meta: null,          // full KV v2 metadata
  revealed: new Set(),
  decoded: new Set(),
  syntax: new Map(),   // key -> language override for the value view
  diff: { a: null, b: null, show: false, decode: true },
};

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k === "style") e.style.cssText = v; // CSSOM is allowed by the CSP, style attributes are not
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "value") e.value = v;
    else if (k === "checked") e.checked = !!v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

/** replaceChildren() that ignores null/false entries. */
function setChildren(parent, ...children) {
  parent.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
}

/** Show or hide the "session expired" bar (login of the auth proxy in front of the app). */
function setSessionExpired(expired) {
  $("#session-bar").classList.toggle("hidden", !expired);
}

function sessionExpiredError() {
  setSessionExpired(true);
  const err = new Error("Your session has expired, sign in again");
  err.status = 401;
  return err;
}

async function api(method, url, body) {
  // "Accept: application/json" makes oauth2-proxy answer 401 instead of redirecting to the
  // login page. "redirect: manual" makes the redirects of other proxies recognisable: the API
  // itself never redirects.
  const opts = { method, headers: { Accept: "application/json" }, redirect: "manual" };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch(url, opts);
  } catch (_) {
    throw new Error("Cannot reach the server. Check your network connection.");
  }
  if (r.type === "opaqueredirect") throw sessionExpiredError();
  let data = null;
  try { data = await r.json(); } catch (_) { /* empty */ }
  // Errors of the backend (including a 401/403 from OpenBao) always have a "detail", and its
  // successful answers are always JSON. Anything else comes from the proxy.
  if (r.ok ? data === null : (r.status === 401 || r.status === 403) && !(data && data.detail)) throw sessionExpiredError();
  setSessionExpired(false);
  if (!r.ok) {
    const msg = (data && (data.detail || data.message)) || `HTTP ${r.status}`;
    const err = new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
    err.status = r.status;
    throw err;
  }
  return data;
}

const qs = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ""))).toString();

let toastTimer;
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), isError ? 6000 : 2200);
}

async function copyText(text, what = "Copied to clipboard") {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = el("textarea", { style: "position:fixed;left:-9999px;top:0" });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    toast(what);
  } catch (e) {
    toast("Copy failed: " + e.message, true);
  }
}

function fmtDate(s) {
  if (!s || s.startsWith("0001")) return "";
  const d = new Date(s);
  return isNaN(d) ? s : d.toLocaleString();
}

function parentFolder(path) {
  const i = path.replace(/\/$/, "").lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}

function baseName(path) {
  const p = path.replace(/\/$/, "");
  return p.slice(p.lastIndexOf("/") + 1);
}

// ---------- base64 ----------
const isB64Key = (k) => /-b64$/i.test(k || "");

function bytesToB64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}
const textToB64 = (s) => bytesToB64(new TextEncoder().encode(s));

/** Returns {ok, text, bytes, binary} */
function decodeB64(s) {
  try {
    const bin = atob(String(s).replace(/\s+/g, ""));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      // Treat as binary when it contains control chars other than tab/newline/CR.
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x08\x0E-\x1F]/.test(text)) return { ok: true, binary: true, bytes };
      return { ok: true, text, bytes };
    } catch (_) {
      return { ok: true, binary: true, bytes };
    }
  } catch (_) {
    return { ok: false };
  }
}

function downloadBytes(bytes, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Grow a textarea with its content (min = its rows attribute, max ~60% of the viewport). */
function autosize(ta) {
  ta.style.height = "auto";
  const max = Math.round(window.innerHeight * 0.6);
  ta.style.height = Math.min(ta.scrollHeight + 2, max) + "px";
  ta.style.overflowY = ta.scrollHeight + 2 > max ? "auto" : "hidden";
}

function generatePassword(len = 32) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.:+=!@%";
  const out = [];
  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out.push(chars[buf[i] % chars.length]);
  return out.join("");
}

const valueToString = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

// --------------------------------------------------------------------------
// Syntax highlighting (highlight.js, vendored in static/vendor/highlight)
// --------------------------------------------------------------------------
const LANGUAGES = [
  ["plaintext", "Plain text"], ["bash", "Bash / Shell"], ["powershell", "PowerShell"],
  ["yaml", "YAML"], ["json", "JSON"], ["xml", "XML / HTML"], ["ini", "INI / TOML"],
  ["properties", "Properties / .env"], ["dockerfile", "Dockerfile"], ["nginx", "Nginx"],
  ["apache", "Apache"], ["python", "Python"], ["javascript", "JavaScript"],
  ["typescript", "TypeScript"], ["sql", "SQL"], ["pgsql", "PostgreSQL"], ["go", "Go"],
  ["java", "Java"], ["csharp", "C#"], ["php", "PHP"], ["ruby", "Ruby"], ["rust", "Rust"],
  ["lua", "Lua"], ["perl", "Perl"], ["markdown", "Markdown"], ["css", "CSS"],
  ["makefile", "Makefile"], ["diff", "Diff"],
];
const LANG_NAMES = Object.fromEntries(LANGUAGES);
// Languages tried by auto detection (kept small to avoid false positives).
const AUTO_LANGS = ["bash", "powershell", "yaml", "json", "xml", "ini", "dockerfile", "nginx", "python", "sql", "javascript", "properties"];
const EXT_LANG = {
  sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", psm1: "powershell", psd1: "powershell",
  yaml: "yaml", yml: "yaml", json: "json", xml: "xml", html: "xml", htm: "xml", svg: "xml",
  ini: "ini", toml: "ini", cfg: "ini", properties: "properties", env: "properties",
  py: "python", js: "javascript", mjs: "javascript", ts: "typescript", sql: "sql",
  go: "go", java: "java", cs: "csharp", php: "php", rb: "ruby", rs: "rust", lua: "lua",
  pl: "perl", md: "markdown", css: "css", mk: "makefile", diff: "diff", patch: "diff",
  pem: "plaintext", crt: "plaintext", key: "plaintext", txt: "plaintext",
};
const NAME_LANG = {
  dockerfile: "dockerfile", containerfile: "dockerfile", makefile: "makefile",
  "nginx.conf": "nginx", "httpd.conf": "apache", ".htaccess": "apache", ".env": "properties",
};
const hasHljs = () => typeof window.hljs !== "undefined";

/** Guess the language of a value from its key name, then from its content. */
function guessLang(key, text) {
  const name = String(key || "").replace(/-b64$/i, "").toLowerCase();
  if (NAME_LANG[name]) return NAME_LANG[name];
  const m = name.match(/\.([a-z0-9]+)$/);
  if (m && EXT_LANG[m[1]]) return EXT_LANG[m[1]];
  if (!hasHljs() || !text) return "plaintext";
  const t = text.trim();
  if (!t.includes("\n") && t.length < 40) return "plaintext"; // passwords, tokens…
  if (/^-----BEGIN [A-Z ]+-----/.test(t)) return "plaintext";  // PEM
  if (/^[[{]/.test(t)) { try { JSON.parse(t); return "json"; } catch (_) { /* not JSON */ } }
  if (/^#!.*\b(ba|z)?sh\b/.test(t)) return "bash";
  if (text.length > 200000) return "plaintext";
  const res = hljs.highlightAuto(text, AUTO_LANGS);
  return res.language && res.relevance >= 6 ? res.language : "plaintext";
}

/** <code> element with highlighted text. highlight.js escapes its input, so
 *  its HTML output is safe to assign. */
function codeEl(text, lang) {
  const code = el("code", { class: "hljs" });
  if (hasHljs() && lang && lang !== "plaintext" && hljs.getLanguage(lang)) {
    code.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    code.classList.add("language-" + lang);
  } else {
    code.textContent = text;
  }
  return code;
}

// --------------------------------------------------------------------------
// CLI command builders
// --------------------------------------------------------------------------
function shq(s) {
  s = String(s);
  if (s !== "" && /^[A-Za-z0-9_\-./:=@,+%]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

const cli = {
  m: (mount = state.mount) => `-mount=${shq(mount)}`,
  ver: (v) => (v ? ` -version=${v}` : ""),
  list: (folder) => `bao kv list ${cli.m()}${folder ? " " + shq(folder) : ""}`,
  /** Shell function that prints every secret path of the mount. */
  walk: () => [
    "walk() {",
    `  bao kv list ${cli.m()} -format=json "$1" </dev/null | jq -r '.[]' | while read -r n; do`,
    '    case "$n" in */) walk "$1$n" ;; *) echo "$1$n" ;; esac',
    "  done",
    "}",
  ].join("\n"),
  searchPaths: (q) => `${cli.walk()}\nwalk ""` + q.split(/\s+/).map((t) => ` | grep -iF -- ${shq(t)}`).join(""),
  searchKeys: (q) => [
    cli.walk(),
    'walk "" | while read -r p; do',
    `  bao read -format=json ${shq(state.mount + "/subkeys/")}"$p" </dev/null 2>/dev/null |`,
    `    jq -r --arg p "$p" --arg q ${shq(q.toLowerCase())} '($q | split(" ")) as $t`,
    "      | .data.subkeys // {} | keys[] | . as $k | ascii_downcase as $l",
    "      | select(any($t[]; . as $x | $l | contains($x)))",
    '      | select(all($t[]; . as $x | "\\($p) \\($l)" | ascii_downcase | contains($x)))',
    "      | \"\\($p): \\($k)\"'",
    "done",
  ].join("\n"),
  get: (path, v) => `bao kv get ${cli.m()}${cli.ver(v)} ${shq(path)}`,
  getJson: (path, v) => `bao kv get ${cli.m()}${cli.ver(v)} -format=json ${shq(path)} | jq ${state.kvVersion === 2 ? ".data.data" : ".data"}`,
  field: (path, key, v) => `bao kv get ${cli.m()}${cli.ver(v)} -field=${shq(key)} ${shq(path)}` + (isB64Key(key) ? " | base64 -d" : ""),
  /** Inline key=value argument; values starting with @ or equal to - would be
   *  interpreted by the CLI as file/stdin, so those fall back to stdin. */
  kvArg: (key, value) => shq(`${key}=${value}`),
  inlineSafe: (value) => !(value.startsWith("@") || value === "-"),
  patchStdin: (path, key, file = "value.txt") =>
    `cat ${shq(file)} | ` + (isB64Key(key) ? "base64 -w0 | " : "") +
    `bao kv patch ${cli.m()} ${shq(path)} ${shq(key + "=-")}`,
  patch: (path, set, remove, cas) => {
    const parts = [`bao kv patch ${cli.m()}`];
    if (cas) parts.push(`-cas=${cas}`);
    for (const k of remove) parts.push(`-remove-data=${shq(k)}`);
    parts.push(shq(path));
    for (const [k, v] of Object.entries(set)) parts.push(cli.kvArg(k, v));
    return parts.join(" ");
  },
  put: (path, data, create) => {
    const parts = [`bao kv put ${cli.m()}`];
    if (create && state.kvVersion === 2) parts.push("-cas=0");
    parts.push(shq(path));
    for (const [k, v] of Object.entries(data)) parts.push(cli.kvArg(k, v));
    return parts.join(" ");
  },
  /** Commands that move keys to another secret. Values go through pipes, never into the
   *  shell history. `to` is {mount, version, path, exists}. */
  move: (path, keys, all, cas, to) => {
    const names = keys.map((k) => JSON.stringify(k));
    const src = `bao kv get ${cli.m()} -format=json ${shq(path)}`;
    const dst = `${cli.m(to.mount)} ${shq(to.path)}`;
    const data = state.kvVersion === 2 ? ".data.data" : ".data";
    const pick = all ? data : `${data} | {${names.join(", ")}}`;
    let copy;
    if (to.version === 1 && to.exists) {
      copy = `jq -s ${shq(`.[0].data + (.[1]${pick})`)} \\\n    <(bao kv get -format=json ${dst}) \\\n    <(${src}) |\n  bao kv put ${dst} -`;
    } else {
      const write = to.exists ? "patch" : to.version === 2 ? "put -cas=0" : "put";
      copy = `${src} |\n  jq ${shq(pick)} |\n  bao kv ${write} ${dst} -`;
    }
    const remove = all ? cli.del(path)
      : state.kvVersion === 2 ? cli.patch(path, {}, keys, cas)
      : `${src} |\n  jq ${shq(`.data | del(${names.map((n) => `.[${n}]`).join(", ")})`)} |\n  bao kv put ${cli.m()} ${shq(path)} -`;
    return { copy, remove };
  },
  del: (path) => `bao kv delete ${cli.m()} ${shq(path)}`,
  delVersions: (path, vs) => `bao kv delete ${cli.m()} -versions=${vs.join(",")} ${shq(path)}`,
  undelete: (path, vs) => `bao kv undelete ${cli.m()} -versions=${vs.join(",")} ${shq(path)}`,
  destroy: (path, vs) => `bao kv destroy ${cli.m()} -versions=${vs.join(",")} ${shq(path)}`,
  metaDelete: (path) => `bao kv metadata delete ${cli.m()} ${shq(path)}`,
  metaGet: (path) => `bao kv metadata get ${cli.m()} ${shq(path)}`,
  rollback: (path, v) => `bao kv rollback ${cli.m()} -version=${v} ${shq(path)}`,
  diff: (path, a, b) =>
    `diff -u <(bao kv get ${cli.m()} -version=${a} -format=json ${shq(path)} | jq -S .data.data) \\\n        <(bao kv get ${cli.m()} -version=${b} -format=json ${shq(path)} | jq -S .data.data)`,
  tokenLookup: () => "bao token lookup",
  tokenRenew: () => "bao token renew",
  exportAddr: () => `export BAO_ADDR=${shq(state.config.cli_addr)}`,
};

function cliBlock(label, cmd, note) {
  return el("div", { class: "cli-block" },
    label ? el("div", { class: "label", text: label }) : null,
    el("pre", { class: "cli-code" },
      codeEl(cmd, "bash"),
      el("button", { class: "btn small copy", title: "Copy to clipboard", onclick: () => copyText(cmd, "Command copied") }, "Copy")),
    note ? el("div", { class: "cli-note", text: note }) : null);
}

function showCli(title, blocks) {
  openModal(title, [
    ...blocks.map((b) => cliBlock(b.label, b.cmd, b.note)),
    el("div", { class: "cli-note" },
      "Requires BAO_ADDR and a token (BAO_TOKEN or 'bao login'). ",
      el("a", { href: "#", onclick: (e) => { e.preventDefault(); copyText(cli.exportAddr(), "export BAO_ADDR copied"); } }, "Copy export BAO_ADDR")),
  ]);
}

// --------------------------------------------------------------------------
// Modal
// --------------------------------------------------------------------------
function openModal(title, content) {
  $("#modal-title").textContent = title;
  const body = $("#modal-body");
  setChildren(body, content);
  $("#modal").classList.remove("hidden");
}
function closeModal() { $("#modal").classList.add("hidden"); }

function confirmModal(title, message, confirmLabel, danger, cliCmd) {
  return new Promise((resolve) => {
    const done = (v) => { closeModal(); resolve(v); };
    openModal(title, [
      el("p", {}, message),
      cliCmd ? cliBlock("CLI equivalent", cliCmd) : null,
      el("div", { class: "btn-row", style: "justify-content:flex-end" },
        el("button", { class: "btn", onclick: () => done(false) }, "Cancel"),
        el("button", { class: "btn " + (danger ? "danger solid" : "primary"), onclick: () => done(true) }, confirmLabel)),
    ]);
  });
}

// --------------------------------------------------------------------------
// Routing (#/mount/path)
// --------------------------------------------------------------------------
function setHash() {
  if (!state.mount) return;
  const p = state.selected || state.folder || "";
  const h = "#/" + encodeURIComponent(state.mount) + "/" + p.split("/").map(encodeURIComponent).join("/");
  if (location.hash !== h) history.replaceState(null, "", h);
}

function parseHash() {
  const h = location.hash.replace(/^#\/?/, "");
  if (!h) return null;
  const i = h.indexOf("/");
  const mount = decodeURIComponent(i < 0 ? h : h.slice(0, i));
  const path = i < 0 ? "" : h.slice(i + 1).split("/").map(decodeURIComponent).join("/");
  return { mount, path };
}

// --------------------------------------------------------------------------
// Sidebar
// --------------------------------------------------------------------------
async function loadMounts() {
  const res = await api("GET", "api/mounts");
  state.mounts = res.mounts;
  const sel = $("#mount-select");
  sel.replaceChildren(...state.mounts.map((m) => el("option", { value: m.name }, m.name)));
  if (!state.mounts.length) {
    $("#main").replaceChildren(el("div", { class: "error-box" }, "No KV secrets engine is visible to this token."));
  }
}

function selectMount(name) {
  const m = state.mounts.find((x) => x.name === name) || state.mounts[0];
  if (!m) return false;
  state.mount = m.name;
  state.kvVersion = m.version;
  $("#mount-select").value = m.name;
  $("#mount-version").textContent = "KV v" + m.version;
  return true;
}

async function loadFolder(folder) {
  state.folder = folder;
  renderBreadcrumb();
  const list = $("#key-list");
  list.replaceChildren(el("li", { class: "empty" }, "Loading…"));
  try {
    const res = await api("GET", "api/list?" + qs({ mount: state.mount, path: folder }));
    state.keys = res.keys;
  } catch (e) {
    state.keys = [];
    list.replaceChildren(el("li", { class: "empty" }, "Error: " + e.message));
    return;
  }
  renderKeyList();
  scheduleSearch(0);
  setHash();
}

function renderBreadcrumb() {
  const bc = $("#breadcrumb");
  const parts = state.folder.split("/").filter(Boolean);
  const items = [el("a", { onclick: () => loadFolder(""), title: cli.list("") }, state.mount + "/")];
  let acc = "";
  for (const p of parts) {
    acc += p + "/";
    const target = acc;
    items.push(el("a", { onclick: () => loadFolder(target) }, p + "/"));
  }
  items.push(el("button", {
    class: "btn ghost small", title: "Show CLI command",
    onclick: () => showCli("List folder", [{ label: "List keys", cmd: cli.list(state.folder) }]),
  }, "CLI"));
  bc.replaceChildren(...items);
}

function renderKeyList() {
  const list = $("#key-list");
  const f = $("#filter").value.trim().toLowerCase();
  const items = [];
  if (state.folder) {
    items.push(el("li", { onclick: () => loadFolder(parentFolder(state.folder)) },
      el("span", { class: "ico" }, "↩"), ".."));
  }
  for (const k of state.keys) {
    if (f && !k.toLowerCase().includes(f)) continue;
    const isDir = k.endsWith("/");
    const full = state.folder + k;
    items.push(el("li", {
      class: !isDir && full === state.selected ? "selected" : "",
      onclick: () => (isDir ? loadFolder(full) : openSecret(full)),
      title: full,
    }, el("span", { class: "ico" }, isDir ? "📁" : "🔑"), k));
  }
  if (!state.keys.length) items.push(el("li", { class: "empty" }, "Empty folder"));
  else if (items.length === (state.folder ? 1 : 0)) items.push(el("li", { class: "empty" }, "No match in this folder"));
  list.replaceChildren(...items);
}

// ---------- search in the whole engine (names only, never values) ----------
let searchTimer;
let searchSeq = 0;

const searchQuery = () => $("#filter").value.trim().replace(/\s+/g, " ");

function scheduleSearch(delay = 250, refresh = false) {
  clearTimeout(searchTimer);
  const seq = ++searchSeq; // drops answers to older queries
  if (!searchQuery()) { $("#search-results").replaceChildren(); return; }
  searchTimer = setTimeout(() => runSearch(seq, refresh), delay);
}

async function runSearch(seq, refresh) {
  const box = $("#search-results");
  const q = searchQuery();
  if (!box.firstChild) box.append(el("p", { class: "search-note" }, "Searching all folders…"));
  try {
    const res = await api("GET", "api/search?" + qs({ mount: state.mount, q, folder: state.folder, refresh: refresh || null }));
    if (seq === searchSeq) renderSearch(q, res);
  } catch (e) {
    if (seq === searchSeq) box.replaceChildren(el("p", { class: "search-note st-removed" }, "Search failed: " + e.message));
  }
}

/** Text with the matching search terms wrapped in <mark>. */
function markTerms(text, q) {
  const re = new RegExp("(" + q.split(" ").map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "ig");
  return text.split(re).map((part, i) => (i % 2 ? el("mark", {}, part) : part));
}

function renderSearch(q, res) {
  const group = (title, hits, total, row) => (hits.length ? [
    el("div", { class: "search-head" }, title, el("span", { class: "badge" }, total > hits.length ? `first ${hits.length} of ${total}` : String(total))),
    el("ul", { class: "key-list" }, hits.map(row)),
  ] : null);
  const notes = [];
  if (res.kv_version === 1) notes.push("Key names cannot be searched in a KV v1 engine.");
  else if (res.unreadable_keys) notes.push(`Key names of ${res.unreadable_keys} secret(s) could not be read. The token's policy needs: path "${state.mount}/subkeys/*" { capabilities = ["read"] }`);
  if (res.denied_folders) notes.push(`${res.denied_folders} folder(s) could not be listed (permission denied).`);
  const { folders, secrets, keys } = res.totals;

  setChildren($("#search-results"),
    el("div", { class: "search-title" },
      el("span", {}, "All folders"),
      el("button", { class: "btn ghost small", title: "Show CLI commands", onclick: () => showCli(`Search '${q}'`, [
        { label: "Secret and folder names", cmd: cli.searchPaths(q), note: "Requires jq." },
        res.kv_version === 2 ? { label: "Key names", cmd: cli.searchKeys(q), note: "Requires jq. Reads key names only, not values." } : null,
      ].filter(Boolean)) }, "CLI")),
    group("Folders", res.folders, folders, (p) => el("li", { title: p, onclick: () => { $("#filter").value = ""; loadFolder(p); } },
      el("span", { class: "ico" }, "📁"), el("span", {}, markTerms(p, q)))),
    group("Secrets", res.secrets, secrets, (p) => el("li", { title: p, onclick: () => openSecret(p) },
      el("span", { class: "ico" }, "🔑"), el("span", {}, markTerms(p, q)))),
    group("Keys", res.keys, keys, (h) => el("li", { title: `${h.key} in ${h.path}`, onclick: () => openSecret(h.path, { focusKey: h.key }) },
      el("span", { class: "ico" }, "🏷"), el("span", {}, el("span", {}, markTerms(h.key, q)), el("span", { class: "hit-path" }, h.path)))),
    !folders && !secrets && !keys ? el("p", { class: "search-note" }, "No other match.") : null,
    notes.map((n) => el("p", { class: "search-note" }, n)));
}

// --------------------------------------------------------------------------
// Secret view
// --------------------------------------------------------------------------
async function openSecret(path, opts = {}) {
  state.selected = path;
  state.viewVersion = opts.version || null;
  state.tab = opts.tab || "data";
  state.focusKey = opts.focusKey || null;
  state.revealed.clear();
  state.decoded.clear();
  state.syntax.clear();
  state.diff = { a: null, b: null, show: false, decode: true };
  if (parentFolder(path) !== state.folder) await loadFolder(parentFolder(path));
  else renderKeyList();
  setHash();
  await reloadSecret();
}

async function reloadSecret() {
  const main = $("#main");
  main.replaceChildren(el("p", { class: "muted" }, "Loading…"));
  const path = state.selected;
  try {
    const [sec, meta] = await Promise.all([
      api("GET", "api/secret?" + qs({ mount: state.mount, path, version: state.viewVersion })),
      state.kvVersion === 2 ? api("GET", "api/metadata?" + qs({ mount: state.mount, path })) : Promise.resolve({ metadata: null }),
    ]);
    if (path !== state.selected) return; // user navigated away
    state.secret = sec;
    state.meta = meta.metadata;
  } catch (e) {
    main.replaceChildren(el("div", { class: "error-box" }, `Cannot read ${path}: ${e.message}`));
    return;
  }
  renderSecret();
  const hit = document.querySelector("#main tr.hit");
  if (hit) hit.scrollIntoView({ block: "center" });
}

function versionsList() {
  if (!state.meta || !state.meta.versions) return [];
  return Object.entries(state.meta.versions)
    .map(([v, info]) => ({ v: Number(v), ...info }))
    .sort((a, b) => b.v - a.v);
}

const versionStatus = (info) => (info.destroyed ? "destroyed" : info.deletion_time ? "deleted" : "active");

function renderSecret() {
  const path = state.selected;
  const meta = state.secret.metadata;
  const current = state.meta ? state.meta.current_version : null;
  const shownVersion = meta ? meta.version : null;

  const head = el("div", { class: "secret-head" },
    el("div", { class: "secret-title" },
      el("h2", { title: path }, path),
      el("div", { class: "meta muted small" },
        state.kvVersion === 2 && meta
          ? [`Version ${shownVersion}`, current && shownVersion !== current ? ` (current: ${current})` : " (current)",
             meta.created_time ? ` · updated ${fmtDate(meta.created_time)}` : ""]
          : "KV v1")),
    el("div", { class: "btn-row" },
      el("button", {
        class: "btn", title: "Show CLI commands",
        onclick: () => showCli("Read secret", [
          { label: "Read whole secret", cmd: cli.get(path, state.viewVersion) },
          { label: "Read as JSON", cmd: cli.getJson(path, state.viewVersion) },
          ...Object.keys(state.secret.data || {}).map((k) => ({ label: `Read field '${k}'`, cmd: cli.field(path, k, state.viewVersion) })),
        ]),
      }, "CLI"),
      el("button", { class: "btn primary", onclick: () => renderEditor("edit") }, "Edit"),
      canMove() ? el("button", { class: "btn", title: "Move keys, or the whole secret, to another place", onclick: () => moveDialog() }, "Move") : null,
      el("button", { class: "btn danger", onclick: deleteMenu }, "Delete")));

  const tabs = state.kvVersion === 2
    ? el("div", { class: "tabs" },
        ...[["data", "Data"], ["versions", `Versions${state.meta ? " (" + Object.keys(state.meta.versions || {}).length + ")" : ""}`], ["diff", "Diff"]]
          .map(([id, label]) => el("button", { class: "tab" + (state.tab === id ? " active" : ""), onclick: () => { state.tab = id; renderSecret(); } }, label)))
    : null;

  let body;
  if (state.tab === "versions") body = renderVersions();
  else if (state.tab === "diff") body = renderDiffTab();
  else body = renderData();

  setChildren($("#main"), head, tabs, body);
}

function renderData() {
  const path = state.selected;
  const meta = state.secret.metadata;
  const data = state.secret.data;
  const wrap = el("div");
  const current = state.meta ? state.meta.current_version : null;

  if (meta && state.viewVersion && meta.version !== current) {
    wrap.append(el("div", { class: "card", style: "padding:10px;margin-bottom:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap" },
      el("span", { style: "flex:1" }, `You are viewing an old version (${meta.version}).`),
      el("button", { class: "btn small", onclick: () => openSecret(path) }, "Show current"),
      data ? el("button", { class: "btn small primary", onclick: () => restoreVersion(meta.version) }, "Restore this version") : null));
  }

  if (!data) {
    const status = meta && meta.destroyed ? "destroyed" : "deleted";
    wrap.append(el("div", { class: "card", style: "padding:16px" },
      el("p", {}, `Version ${meta ? meta.version : ""} is ${status}${meta && meta.deletion_time ? " (" + fmtDate(meta.deletion_time) + ")" : ""}.`),
      status === "deleted" ? el("div", { class: "btn-row" },
        el("button", { class: "btn primary", onclick: () => undeleteVersions([meta.version]) }, "Undelete"),
        el("button", { class: "btn ghost small", onclick: () => showCli("Undelete", [{ cmd: cli.undelete(path, [meta.version]) }]) }, "CLI")) : null));
    return wrap;
  }

  const keys = Object.keys(data).sort((a, b) => a.localeCompare(b));
  const rows = keys.map((k) => valueRow(path, k, data[k]));
  wrap.append(el("div", { class: "card" },
    el("table", { class: "kv-table" },
      el("thead", {}, el("tr", {}, el("th", {}, "Key"), el("th", {}, "Value"),
        el("th", { class: "actions" },
          el("button", {
            class: "btn ghost small",
            onclick: () => {
              const all = keys.every((k) => state.revealed.has(k));
              keys.forEach((k) => (all ? state.revealed.delete(k) : state.revealed.add(k)));
              renderSecret();
            },
          }, "Reveal all")))),
      el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colspan: 3, class: "muted" }, "No keys"))))));
  return wrap;
}

function valueRow(path, key, raw) {
  const str = valueToString(raw);
  const b64 = isB64Key(key);
  const revealed = state.revealed.has(key);
  const decoded = b64 && state.decoded.has(key);
  let display = str;
  let note = null;
  let dec = null;
  if (b64) {
    dec = decodeB64(str);
    if (decoded) {
      if (!dec.ok) note = el("div", { class: "value-note st-removed" }, "Not valid base64");
      else if (dec.binary) {
        display = `<binary data, ${dec.bytes.length} bytes>`;
        note = el("div", { class: "value-note" },
          el("button", { class: "btn small", onclick: () => downloadBytes(dec.bytes, key.replace(/-b64$/i, "")) }, "Download decoded file"));
      } else display = dec.text;
    }
  }
  const copyValue = decoded && dec && dec.ok && !dec.binary ? dec.text : str;
  // Syntax highlight real text only (not raw base64 or binary placeholders).
  const isText = !b64 || (decoded && dec && dec.ok && !dec.binary);
  const autoLang = revealed && isText ? guessLang(key, display) : "plaintext";
  const lang = state.syntax.get(key) || autoLang;
  const showLangPicker = revealed && isText && (display.includes("\n") || autoLang !== "plaintext" || state.syntax.has(key));
  const langPicker = showLangPicker ? el("div", { class: "value-note syntax-pick" },
    el("label", {}, "Syntax ",
      el("select", { onchange: (e) => { e.target.value === "auto" ? state.syntax.delete(key) : state.syntax.set(key, e.target.value); renderSecret(); } },
        el("option", { value: "auto", selected: !state.syntax.has(key) }, `Auto (${LANG_NAMES[autoLang] || autoLang})`),
        ...LANGUAGES.map(([id, label]) => el("option", { value: id, selected: state.syntax.get(key) === id }, label))))) : null;
  return el("tr", { class: key === state.focusKey ? "hit" : null },
    el("td", { class: "key" }, key, b64 ? [" ", el("span", { class: "badge b64", title: "Base64 encoded value" }, "b64")] : null),
    el("td", {},
      revealed
        ? el("pre", { class: "value-box" }, codeEl(display, isText ? lang : "plaintext"))
        : el("div", { class: "value-box masked" }, "••••••••••••"),
      decoded ? el("div", { class: "value-note muted" }, "Showing decoded value") : null,
      revealed ? note : null,
      langPicker),
    el("td", { class: "actions" },
      el("div", { class: "btn-row" },
        el("button", { class: "btn small", title: revealed ? "Hide" : "Reveal", onclick: () => { revealed ? state.revealed.delete(key) : state.revealed.add(key); renderSecret(); } }, revealed ? "Hide" : "Show"),
        b64 ? el("button", { class: "btn small" + (decoded ? " active" : ""), title: "Decode base64", onclick: () => { decoded ? state.decoded.delete(key) : (state.decoded.add(key), state.revealed.add(key)); renderSecret(); } }, "Decode") : null,
        el("button", { class: "btn small", title: decoded ? "Copy decoded value" : "Copy value", onclick: () => copyText(copyValue, decoded ? "Decoded value copied" : "Value copied") }, "Copy"),
        el("button", {
          class: "btn small", title: "CLI commands for this key",
          onclick: () => showCli(`Key '${key}'`, [
            { label: "Read" + (b64 ? " (decoded)" : ""), cmd: cli.field(path, key, state.viewVersion) },
            { label: "Update from file", cmd: cli.patchStdin(path, key), note: b64 ? "The file is base64 encoded before it is stored." : "Replace value.txt with your file. Trailing newlines in the file are kept." },
          ]),
        }, "CLI"),
        canMove() ? el("button", { class: "btn small", title: "Move this key to another secret", onclick: () => moveDialog(key) }, "Move") : null)));
}

// ---------- versions ----------
function renderVersions() {
  const path = state.selected;
  const vs = versionsList();
  const current = state.meta.current_version;
  const rows = vs.map((info) => {
    const st = versionStatus(info);
    return el("tr", {},
      el("td", {}, String(info.v), info.v === current ? [" ", el("span", { class: "badge current" }, "current")] : null),
      el("td", {}, fmtDate(info.created_time)),
      el("td", {}, st === "active" ? "active" : el("span", { class: "badge " + st }, st), info.deletion_time && !info.destroyed ? el("span", { class: "muted small" }, " " + fmtDate(info.deletion_time)) : null),
      el("td", { class: "actions" }, el("div", { class: "btn-row" },
        st !== "destroyed" ? el("button", { class: "btn small", onclick: () => openSecret(path, { version: info.v }) }, "View") : null,
        info.v > 1 ? el("button", { class: "btn small", onclick: () => { state.diff.a = prevReadable(info.v); state.diff.b = info.v; state.tab = "diff"; renderSecret(); } }, "Diff prev") : null,
        st === "active" && info.v !== current ? el("button", { class: "btn small", onclick: () => restoreVersion(info.v) }, "Restore") : null,
        st === "active" ? el("button", { class: "btn small danger", onclick: () => deleteVersions([info.v]) }, "Delete") : null,
        st === "deleted" ? el("button", { class: "btn small", onclick: () => undeleteVersions([info.v]) }, "Undelete") : null,
        st !== "destroyed" ? el("button", { class: "btn small danger", onclick: () => destroyVersions([info.v]) }, "Destroy") : null)));
  });
  return el("div", {},
    el("div", { class: "btn-row", style: "margin-bottom:10px" },
      el("span", { class: "muted small", style: "flex:1" },
        `max_versions: ${state.meta.max_versions || "default"} · created ${fmtDate(state.meta.created_time)} · updated ${fmtDate(state.meta.updated_time)}`),
      el("button", { class: "btn small", onclick: () => showCli("Metadata", [{ label: "Show metadata and versions", cmd: cli.metaGet(path) }]) }, "CLI")),
    el("div", { class: "card" },
      el("table", { class: "kv-table ver-table" },
        el("thead", {}, el("tr", {}, el("th", {}, "Version"), el("th", {}, "Created"), el("th", {}, "Status"), el("th", { class: "actions" }, "Actions"))),
        el("tbody", {}, rows))));
}

function prevReadable(v) {
  const vs = versionsList().filter((x) => x.v < v && versionStatus(x) === "active");
  return vs.length ? vs[0].v : v - 1;
}

// ---------- diff ----------
/** Line based LCS diff. Returns [{t:'ctx'|'add'|'del', s}] */
function lineDiff(a, b) {
  const A = a.split("\n"), B = b.split("\n");
  const n = A.length, m = B.length;
  if (n * m > 4_000_000) {
    return [...A.map((s) => ({ t: "del", s })), ...B.map((s) => ({ t: "add", s }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: "ctx", s: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: "del", s: A[i++] });
    else out.push({ t: "add", s: B[j++] });
  }
  while (i < n) out.push({ t: "del", s: A[i++] });
  while (j < m) out.push({ t: "add", s: B[j++] });
  return out;
}

function renderDiffTab() {
  const path = state.selected;
  const vs = versionsList().filter((x) => versionStatus(x) === "active");
  const wrap = el("div");
  if (vs.length < 2) {
    wrap.append(el("p", { class: "muted" }, "At least two readable (not deleted) versions are needed for a diff."));
    return wrap;
  }
  if (!state.diff.b || !vs.find((x) => x.v === state.diff.b)) state.diff.b = vs[0].v;
  if (!state.diff.a || !vs.find((x) => x.v === state.diff.a)) state.diff.a = (vs.find((x) => x.v < state.diff.b) || vs[1]).v;

  const mkSel = (which) => el("select", {
    onchange: (e) => { state.diff[which] = Number(e.target.value); renderSecret(); },
  }, ...vs.map((x) => {
    const o = el("option", { value: x.v }, `v${x.v} – ${fmtDate(x.created_time)}`);
    if (x.v === state.diff[which]) o.selected = true;
    return o;
  }));

  const result = el("div", { class: "card" }, el("p", { class: "muted", style: "padding:10px" }, "Loading…"));
  wrap.append(
    el("div", { class: "diff-controls" },
      el("span", {}, "From"), mkSel("a"), el("span", {}, "to"), mkSel("b"),
      el("button", { class: "btn small", title: "Swap", onclick: () => { [state.diff.a, state.diff.b] = [state.diff.b, state.diff.a]; renderSecret(); } }, "⇄"),
      el("label", { class: "small" }, el("input", { type: "checkbox", checked: state.diff.show, onchange: (e) => { state.diff.show = e.target.checked; renderSecret(); } }), " Show values"),
      el("label", { class: "small" }, el("input", { type: "checkbox", checked: state.diff.decode, onchange: (e) => { state.diff.decode = e.target.checked; renderSecret(); } }), " Decode -b64 keys"),
      el("button", { class: "btn small", onclick: () => showCli("Diff versions", [{ cmd: cli.diff(path, state.diff.a, state.diff.b), note: "Requires bash (process substitution) and jq." }]) }, "CLI")),
    result);

  const { a, b } = state.diff;
  Promise.all([
    api("GET", "api/secret?" + qs({ mount: state.mount, path, version: a })),
    api("GET", "api/secret?" + qs({ mount: state.mount, path, version: b })),
  ]).then(([ra, rb]) => {
    if (state.tab !== "diff" || state.selected !== path) return;
    setChildren(result, ...diffView(ra.data || {}, rb.data || {}));
  }).catch((e) => result.replaceChildren(el("div", { class: "error-box" }, e.message)));
  return wrap;
}

function diffView(da, db) {
  const keys = [...new Set([...Object.keys(da), ...Object.keys(db)])].sort((x, y) => x.localeCompare(y));
  const norm = (k, v) => {
    if (v === undefined) return undefined;
    const s = valueToString(v);
    if (state.diff.decode && isB64Key(k)) {
      const d = decodeB64(s);
      if (d.ok && !d.binary) return d.text;
      if (d.ok && d.binary) return `<binary data, ${d.bytes.length} bytes, base64: ${s}>`;
    }
    return s;
  };
  let changes = 0;
  const blocks = keys.map((k) => {
    const va = norm(k, da[k]), vb = norm(k, db[k]);
    const st = va === undefined ? "added" : vb === undefined ? "removed" : va === vb ? "unchanged" : "changed";
    if (st !== "unchanged") changes++;
    let lines = [];
    if (st === "added") lines = vb.split("\n").map((s) => ({ t: "add", s }));
    else if (st === "removed") lines = va.split("\n").map((s) => ({ t: "del", s }));
    else if (st === "changed") lines = lineDiff(va, vb);
    const adds = lines.filter((l) => l.t === "add").length, dels = lines.filter((l) => l.t === "del").length;
    return el("div", { class: "diff-key" },
      el("div", { class: "diff-key-head" },
        el("span", { class: "st-" + st }, { added: "+", removed: "−", changed: "~", unchanged: "=" }[st]),
        el("span", { class: "diff-key-name", style: "flex:1" }, k),
        el("span", { class: "small st-" + st }, st + (st === "changed" ? ` (+${adds} −${dels} lines)` : ""))),
      state.diff.show && st !== "unchanged"
        ? el("div", { class: "diff-lines" }, ...lines.map((l) => el("div", { class: l.t }, (l.t === "add" ? "+ " : l.t === "del" ? "- " : "  ") + l.s)))
        : null);
  });
  return [
    el("div", { class: "diff-key-head", style: "background:transparent;font-family:inherit" },
      changes ? `${changes} key(s) differ` : "No differences", state.diff.show ? "" : el("span", { class: "muted small" }, " · values hidden")),
    ...blocks,
  ];
}

// --------------------------------------------------------------------------
// Editor (create + patch)
// --------------------------------------------------------------------------
async function renderEditor(mode) {
  const isCreate = mode === "create";
  let original = {};
  let cas = null;
  let path = state.selected;

  if (!isCreate) {
    // Always edit on top of the latest version.
    try {
      const sec = await api("GET", "api/secret?" + qs({ mount: state.mount, path }));
      original = sec.data || {};
      cas = sec.metadata ? sec.metadata.version : null;
    } catch (e) {
      toast("Cannot load latest version: " + e.message, true);
      return;
    }
  }

  const rows = Object.keys(original).sort((a, b) => a.localeCompare(b)).map((k) => {
    const raw = valueToString(original[k]);
    const row = { orig: k, key: k, value: raw, plain: false, removed: false };
    if (isB64Key(k)) {
      const d = decodeB64(raw);
      if (d.ok && !d.binary) { row.value = d.text; row.plain = true; }
    }
    return row;
  });
  if (isCreate) rows.push({ orig: null, key: "", value: "", plain: true, removed: false });

  const pathInput = isCreate ? el("input", { type: "text", value: state.folder, placeholder: "folder/name", style: "width:100%" }) : null;
  const tbody = el("tbody");
  const main = $("#main");

  const finalValue = (r) => (isB64Key(r.key) && r.plain ? textToB64(r.value) : r.value);

  function computeChanges() {
    const set = {}, remove = [];
    const errors = [];
    const seen = new Set();
    for (const r of rows) {
      const key = r.key.trim();
      if (r.removed) { if (r.orig) remove.push(r.orig); continue; }
      if (!key) { if (r.value) errors.push("A value has an empty key"); continue; }
      if (seen.has(key)) errors.push(`Duplicate key '${key}'`);
      seen.add(key);
      if (r.orig && r.orig !== key) remove.push(r.orig);
      const v = finalValue({ ...r, key });
      if (r.orig !== key || valueToString(original[key]) !== v) set[key] = v;
    }
    // A key renamed onto another removed key: do not remove what we set.
    const rm = [...new Set(remove)].filter((k) => !(k in set));
    return { set, remove: rm, errors };
  }

  function rowEl(r) {
    const tr = el("tr", { class: "edit-row" + (r.removed ? " removed" : "") });
    const keyIn = el("input", { class: "key-input", type: "text", value: r.key, placeholder: "key", disabled: r.removed });
    const valIn = el("textarea", { rows: 3, placeholder: "value", disabled: r.removed, spellcheck: "false", autocomplete: "off" });
    valIn.value = r.value;
    // Highlighted layer behind the (transparent-text) textarea.
    const hl = el("pre", { class: "code-hl", "aria-hidden": "true" });
    const editor = el("div", { class: "code-editor" }, hl, valIn);
    let autoOpt = null;
    const autoLang = () => {
      if (isB64Key(r.key) && !r.plain) return "plaintext"; // raw base64
      if (r.value.length > 100000) return "plaintext";
      return guessLang(r.key, r.value);
    };
    const paint = () => {
      const detected = autoLang();
      const lang = r.lang || detected;
      // A trailing newline would not get its own line in <pre> without the extra space.
      hl.replaceChildren(codeEl(r.value.endsWith("\n") || !r.value ? r.value + " " : r.value, lang));
      if (autoOpt) autoOpt.textContent = `Auto (${LANG_NAMES[detected] || detected})`;
      hl.style.overflowY = valIn.style.overflowY;
      hl.scrollTop = valIn.scrollTop;
      hl.scrollLeft = valIn.scrollLeft;
    };
    const sync = () => { autosize(valIn); paint(); };
    valIn.addEventListener("scroll", () => { hl.scrollTop = valIn.scrollTop; hl.scrollLeft = valIn.scrollLeft; });
    // autosize needs the element in the DOM, and the text wraps differently after the width
    // changes (rotated phone, resized window). The observer also fires once at the start.
    let width = 0;
    new ResizeObserver(() => {
      if (editor.clientWidth === width) return;
      width = editor.clientWidth;
      if (width) requestAnimationFrame(sync);
    }).observe(editor);
    const opts = el("div", { class: "edit-opts" });
    const fileIn = el("input", { type: "file", class: "hidden" });

    const drawOpts = () => {
      const b64 = isB64Key(r.key);
      setChildren(opts,
        b64 ? el("label", { title: "If checked, the text is base64 encoded on save" },
          el("input", { type: "checkbox", checked: r.plain, disabled: r.removed, onchange: (e) => {
            // Convert the textarea content between plain text and base64.
            if (e.target.checked) {
              const d = decodeB64(r.value);
              if (!d.ok || d.binary) { e.target.checked = false; toast("Value is not base64 encoded text", true); return; }
              r.value = d.text;
            } else r.value = textToB64(r.value);
            r.plain = e.target.checked; valIn.value = r.value; sync();
          } }), " plain text (encode to base64 on save)") : null,
        b64 ? el("span", { class: "badge b64" }, "b64") : null,
        el("label", { class: "syntax-pick" }, "Syntax ",
          el("select", { disabled: r.removed, onchange: (e) => { r.lang = e.target.value === "auto" ? null : e.target.value; paint(); } },
            (autoOpt = el("option", { value: "auto", selected: !r.lang }, "Auto")),
            ...LANGUAGES.map(([id, label]) => el("option", { value: id, selected: r.lang === id }, label)))));
    };
    keyIn.addEventListener("input", () => { r.key = keyIn.value; drawOpts(); paint(); });
    valIn.addEventListener("input", () => { r.value = valIn.value; sync(); });
    fileIn.addEventListener("change", async () => {
      const f = fileIn.files[0];
      if (!f) return;
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (isB64Key(r.key)) { r.value = bytesToB64(bytes); r.plain = false; }
      else {
        try { r.value = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch (_) { toast("Binary file: use a key ending with -b64", true); return; }
      }
      if (!r.key) { r.key = f.name; keyIn.value = f.name; }
      valIn.value = r.value;
      drawOpts();
      sync();
      toast(`Loaded ${f.name} (${bytes.length} bytes)`);
    });
    drawOpts();

    tr.append(
      el("td", { class: "key" }, keyIn),
      el("td", {}, editor, opts),
      el("td", { class: "actions" }, el("div", { class: "btn-row" },
        el("button", { class: "btn small", title: "Generate a random password", disabled: r.removed, onclick: () => {
          r.value = generatePassword(); valIn.value = r.value;
          if (isB64Key(r.key)) r.plain = true;
          drawOpts();
          sync();
        } }, "Gen"),
        el("button", { class: "btn small", title: "Load value from a file", disabled: r.removed, onclick: () => fileIn.click() }, "File"),
        fileIn,
        !isCreate && r.key ? el("button", {
          class: "btn small", title: "CLI command to update this key",
          onclick: () => {
            const v = finalValue(r);
            const blocks = [{ label: "Update this key from a file", cmd: cli.patchStdin(path, r.key), note: isB64Key(r.key) ? "The file is base64 encoded before it is stored." : "Replace value.txt with your file." }];
            if (cli.inlineSafe(v)) blocks.push({ label: "Update this key inline (value is visible in shell history!)", cmd: cli.patch(path, { [r.key]: v }, [], null) });
            if (state.kvVersion === 1) blocks.forEach((b) => (b.note = "KV v1 has no patch: use 'bao kv put' with all keys."));
            showCli(`Update '${r.key}'`, blocks);
          },
        }, "CLI") : null,
        el("button", { class: "btn small danger", title: r.removed ? "Keep key" : "Remove key", onclick: () => {
          if (!r.orig) { rows.splice(rows.indexOf(r), 1); tr.remove(); return; }
          r.removed = !r.removed; tr.replaceWith(rowEl(r));
        } }, r.removed ? "Undo" : "✕"))));
    return tr;
  }

  const redrawRows = () => tbody.replaceChildren(...rows.map(rowEl));
  redrawRows();

  async function save() {
    const { set, remove, errors } = computeChanges();
    if (errors.length) { toast(errors[0], true); return; }
    try {
      if (isCreate) {
        const p = pathInput.value.trim().replace(/^\/+/, "");
        if (!p || p.endsWith("/")) { toast("Enter a secret path (not a folder)", true); return; }
        if (!Object.keys(set).length) { toast("Add at least one key", true); return; }
        await api("POST", "api/secret", { mount: state.mount, path: p, data: set });
        toast("Secret created");
        await loadFolder(parentFolder(p));
        await openSecret(p);
      } else {
        if (!Object.keys(set).length && !remove.length) { toast("No changes"); return; }
        const patch = { ...set };
        remove.forEach((k) => (patch[k] = null));
        await api("PATCH", "api/secret", { mount: state.mount, path, data: patch, cas });
        toast("Secret updated");
        await openSecret(path);
      }
    } catch (e) {
      toast((e.status === 400 && /check-and-set/i.test(e.message) ? "Conflict: the secret was modified meanwhile. Reload and try again. " : "") + e.message, true);
    }
  }

  function showSaveCli() {
    const { set, remove } = computeChanges();
    if (isCreate) {
      const p = pathInput.value.trim() || "<path>";
      showCli("Create secret", [{ label: "Create (fails if it exists)", cmd: cli.put(p, set, true), note: "Values are visible in shell history. Use key=@file or key=- (stdin) for sensitive or multi-line values." }]);
      return;
    }
    if (state.kvVersion === 1) {
      const merged = { ...original };
      remove.forEach((k) => delete merged[k]);
      Object.assign(merged, set);
      showCli("Update secret (KV v1)", [{ cmd: cli.put(path, Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, valueToString(v)]))), note: "KV v1 has no patch: the whole secret is rewritten." }]);
      return;
    }
    if (!Object.keys(set).length && !remove.length) { toast("No changes yet"); return; }
    const blocks = [{ label: "Patch with the pending changes", cmd: cli.patch(path, set, remove, cas), note: "Values are visible in shell history. -cas makes it fail if someone changed the secret meanwhile." }];
    for (const k of Object.keys(set)) blocks.push({ label: `Update '${k}' from a file`, cmd: cli.patchStdin(path, k) });
    showCli("Update secret", blocks);
  }

  setChildren(main,
    el("div", { class: "secret-head" },
      el("div", { class: "secret-title" },
        el("h2", {}, isCreate ? "New secret" : "Edit " + path),
        el("div", { class: "meta muted small" }, isCreate
          ? `Engine: ${state.mount} · keys ending with -b64 are stored base64 encoded`
          : `Editing on top of version ${cas ?? "-"} · only changed keys are patched`))),
    isCreate ? el("div", { class: "field" }, el("label", {}, "Path"), pathInput) : null,
    el("div", { class: "card" },
      el("table", { class: "kv-table" },
        el("thead", {}, el("tr", {}, el("th", {}, "Key"), el("th", {}, "Value"), el("th", { class: "actions" }, ""))),
        tbody),
      el("div", { class: "form-foot" },
        el("button", { class: "btn", onclick: () => { const r = { orig: null, key: "", value: "", plain: true, removed: false }; rows.push(r); tbody.append(rowEl(r)); } }, "+ Add key"),
        el("span", { class: "spacer" }),
        el("button", { class: "btn", onclick: showSaveCli }, "CLI"),
        el("button", { class: "btn", onclick: () => (isCreate ? (state.selected ? openSecret(state.selected) : showEmpty()) : openSecret(path)) }, "Cancel"),
        el("button", { class: "btn primary", onclick: save }, isCreate ? "Create" : "Save"))));
  if (pathInput) pathInput.focus();
}

function showEmpty() {
  state.selected = null;
  renderKeyList();
  setHash();
  $("#main").replaceChildren(el("div", { class: "empty-state" },
    el("h2", {}, "Select a secret"),
    el("p", { class: "muted" }, "Browse folders on the left, or create a new secret with + New.")));
}

// --------------------------------------------------------------------------
// Move keys to another secret
// --------------------------------------------------------------------------
/** Only keys of the latest version can be moved. */
function canMove() {
  const { data, metadata } = state.secret;
  return !!data && Object.keys(data).length > 0 && (!metadata || !state.meta || metadata.version === state.meta.current_version);
}

/** Dialog to move one key (preselected), several keys or, without `key`, the whole secret. */
function moveDialog(key) {
  const path = state.selected;
  const cas = state.secret.metadata ? state.secret.metadata.version : null;
  const keys = Object.keys(state.secret.data).sort((a, b) => a.localeCompare(b));
  const chosen = new Set(key ? [key] : keys);
  let listed = null;     // folder shown in the suggestions, as "mount/folder"
  let names = [];        // its content
  let busy = false;

  const boxes = keys.map((k) => el("input", { type: "checkbox", checked: chosen.has(k), onchange: (e) => { e.target.checked ? chosen.add(k) : chosen.delete(k); draw(); } }));
  const allBox = el("input", { type: "checkbox", onchange: () => {
    keys.forEach((k, i) => { boxes[i].checked = allBox.checked; allBox.checked ? chosen.add(k) : chosen.delete(k); });
    draw();
  } });
  const mountSel = el("select", { id: "move-mount", onchange: () => { suggest(); draw(); } },
    state.mounts.map((m) => el("option", { value: m.name, selected: m.name === state.mount }, m.name)));
  const pathIn = el("input", { id: "move-path", type: "text", value: state.folder, placeholder: "folder/name", list: "move-paths", autocomplete: "off", spellcheck: "false", oninput: () => { suggest(); draw(); } });
  const options = el("datalist", { id: "move-paths" });
  const overwrite = el("input", { type: "checkbox" });
  const hint = el("div", { class: "cli-note" });
  const error = el("div", { class: "error-box move-error hidden", role: "alert" });
  const commands = el("div");
  const moveBtn = el("button", { class: "btn primary", onclick: submit }, "Move");

  function target() {
    const p = pathIn.value.trim().split("/").filter(Boolean).join("/");
    const mount = mountSel.value;
    return {
      mount, path: p,
      valid: !!p && !pathIn.value.trim().endsWith("/") && !(mount === state.mount && p === path),
      known: listed === `${mount}/${parentFolder(p)}`,
      version: state.mounts.find((m) => m.name === mount).version,
      exists: names.includes(baseName(p)),
    };
  }

  /** Offer the content of the folder being typed. */
  let seq = 0;
  async function suggest() {
    const mount = mountSel.value;
    const folder = parentFolder(pathIn.value.trim().replace(/^\/+/, "") + "x");
    if (listed === `${mount}/${folder}`) return;
    const n = ++seq;
    listed = null;
    await new Promise((r) => setTimeout(r, 200));
    if (n !== seq) return;
    let found = [];
    try { found = (await api("GET", "api/list?" + qs({ mount, path: folder }))).keys; } catch (_) { /* only a suggestion */ }
    if (n !== seq) return;
    names = found;
    listed = `${mount}/${folder}`;
    options.replaceChildren(...names.map((k) => el("option", { value: folder + k })));
    draw();
  }

  function draw() {
    const to = target();
    const all = chosen.size === keys.length;
    allBox.checked = all;
    allBox.indeterminate = chosen.size > 0 && !all;
    moveBtn.disabled = busy || !chosen.size || !to.valid;
    moveBtn.textContent = chosen.size ? `Move ${chosen.size} key${chosen.size > 1 ? "s" : ""}` : "Move";
    error.classList.add("hidden");
    const after = !all ? "" : state.kvVersion === 2
      ? " No key is left here, so the latest version of this secret is deleted (it can be undeleted)."
      : " No key is left here, so this secret is deleted.";
    hint.textContent = (!to.valid ? "Enter the path of another secret, new or existing."
      : !to.known ? "" : to.exists ? "The keys are added to the existing secret." : "A new secret is created.") + after;
    if (!chosen.size || !to.valid) { commands.replaceChildren(); return; }
    const cmd = cli.move(path, keys.filter((k) => chosen.has(k)), all, cas, to);
    setChildren(commands,
      cliBlock("CLI: 1. copy to the destination", cmd.copy, "Requires jq. Overwrites keys of the same name at the destination."),
      cliBlock("CLI: 2. remove from here", cmd.remove));
  }

  async function submit() {
    const to = target();
    const mount = state.mount;
    busy = true;
    draw();
    try {
      const res = await api("POST", "api/move", { mount, path, keys: [...chosen], cas, to_mount: to.mount, to_path: to.path, overwrite: overwrite.checked });
      closeModal();
      toast(`Moved to ${to.mount}/${to.path}`);
      if (res.source_deleted) {
        selectMount(to.mount);
        await loadFolder(parentFolder(to.path));
        await openSecret(to.path);
      } else {
        await loadFolder(state.folder); // the new secret may be in this folder
        await openSecret(path);
      }
    } catch (e) {
      busy = false;
      draw();
      error.textContent = e.message;
      error.classList.remove("hidden");
    }
  }

  openModal("Move keys", [
    el("div", { class: "cli-note move-source" }, `From ${state.mount}/${path}`),
    el("div", { class: "move-keys" },
      keys.length > 1 ? el("label", { class: "muted" }, allBox, "All keys") : null,
      keys.map((k, i) => el("label", { class: "move-key" }, boxes[i], k))),
    el("div", { class: "move-target" },
      el("div", { class: "field" }, el("label", { for: "move-mount" }, "Engine"), mountSel),
      el("div", { class: "field" }, el("label", { for: "move-path" }, "Destination secret"), pathIn, options)),
    hint,
    el("label", { class: "move-overwrite" }, overwrite, "Overwrite keys that already exist at the destination"),
    error,
    el("div", { class: "btn-row move-foot" },
      el("button", { class: "btn", onclick: closeModal }, "Cancel"), moveBtn),
    commands,
    state.kvVersion === 2 ? el("div", { class: "cli-note" }, "The version history stays here: older versions of this secret still contain the moved values.") : null,
  ]);
  draw();
  suggest();
  pathIn.focus();
}

// --------------------------------------------------------------------------
// Delete / undelete / restore
// --------------------------------------------------------------------------
function deleteMenu() {
  const path = state.selected;
  if (state.kvVersion === 1) {
    confirmModal("Delete secret", `Permanently delete '${path}'?`, "Delete", true, cli.del(path)).then(async (ok) => {
      if (!ok) return;
      try { await api("DELETE", "api/secret?" + qs({ mount: state.mount, path, mode: "latest" })); toast("Deleted"); await loadFolder(state.folder); showEmpty(); }
      catch (e) { toast(e.message, true); }
    });
    return;
  }
  const current = state.meta ? state.meta.current_version : null;
  openModal("Delete secret", [
    el("p", {}, el("b", {}, "Delete latest version"), " – soft delete version ", String(current), ". It can be undeleted later."),
    cliBlock(null, cli.del(path)),
    el("div", { class: "btn-row", style: "justify-content:flex-end;margin-bottom:18px" },
      el("button", { class: "btn danger", onclick: async () => {
        closeModal();
        try { await api("DELETE", "api/secret?" + qs({ mount: state.mount, path, mode: "latest" })); toast("Latest version deleted"); await openSecret(path); }
        catch (e) { toast(e.message, true); }
      } }, "Delete latest version")),
    el("p", {}, el("b", {}, "Delete permanently"), " – remove all versions and metadata. This cannot be undone."),
    cliBlock(null, cli.metaDelete(path)),
    el("div", { class: "btn-row", style: "justify-content:flex-end" },
      el("button", { class: "btn danger solid", onclick: async () => {
        closeModal();
        const ok = await confirmModal("Delete permanently", `Really delete '${path}' and ALL of its versions? This cannot be undone.`, "Delete permanently", true);
        if (!ok) return;
        try { await api("DELETE", "api/secret?" + qs({ mount: state.mount, path, mode: "all" })); toast("Secret deleted permanently"); await loadFolder(state.folder); showEmpty(); }
        catch (e) { toast(e.message, true); }
      } }, "Delete permanently")),
  ]);
}

async function deleteVersions(vs) {
  const path = state.selected;
  if (!(await confirmModal("Delete version", `Soft delete version ${vs.join(", ")} of '${path}'?`, "Delete", true, cli.delVersions(path, vs)))) return;
  try { await api("DELETE", "api/secret?" + qs({ mount: state.mount, path, mode: "versions", versions: vs.join(",") })); toast("Deleted"); await openSecret(path, { tab: "versions" }); }
  catch (e) { toast(e.message, true); }
}

async function destroyVersions(vs) {
  const path = state.selected;
  if (!(await confirmModal("Destroy version", `Permanently destroy version ${vs.join(", ")} of '${path}'? This cannot be undone.`, "Destroy", true, cli.destroy(path, vs)))) return;
  try { await api("DELETE", "api/secret?" + qs({ mount: state.mount, path, mode: "destroy", versions: vs.join(",") })); toast("Destroyed"); await openSecret(path, { tab: "versions" }); }
  catch (e) { toast(e.message, true); }
}

async function undeleteVersions(vs) {
  const path = state.selected;
  try { await api("POST", "api/undelete", { mount: state.mount, path, versions: vs }); toast("Undeleted"); await openSecret(path, { tab: state.tab === "versions" ? "versions" : "data", version: state.viewVersion }); }
  catch (e) { toast(e.message, true); }
}

async function restoreVersion(v) {
  const path = state.selected;
  if (!(await confirmModal("Restore version", `Create a new version of '${path}' with the data of version ${v}?`, "Restore", false, cli.rollback(path, v)))) return;
  try {
    const [old, cur] = await Promise.all([
      api("GET", "api/secret?" + qs({ mount: state.mount, path, version: v })),
      api("GET", "api/secret?" + qs({ mount: state.mount, path })),
    ]);
    const patch = { ...(old.data || {}) };
    for (const k of Object.keys(cur.data || {})) if (!(k in patch)) patch[k] = null;
    await api("PATCH", "api/secret", { mount: state.mount, path, data: patch, cas: cur.metadata ? cur.metadata.version : null });
    toast(`Version ${v} restored`);
    await openSecret(path);
  } catch (e) { toast(e.message, true); }
}

// --------------------------------------------------------------------------
// Token (the backend's own token: status and renewal)
// --------------------------------------------------------------------------
function fmtDuration(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m` : `${sec}s`;
}

function renderTokenInfo(t) {
  const info = $("#token-info");
  info.textContent = (t.display_name || "token") + (t.expire_time ? ` · expires in ${fmtDuration(t.ttl)}` : "");
  info.classList.toggle("danger", !!t.last_error);
  $("#token-renew").classList.toggle("hidden", !t.renewable);
}

async function loadToken() {
  try {
    const t = await api("GET", "api/token");
    renderTokenInfo(t);
    return t;
  } catch (e) {
    const info = $("#token-info");
    info.textContent = "Token error";
    info.classList.add("danger");
    throw e;
  }
}

/** Renew the token. Returns the new token status, or null on failure. */
async function renewToken() {
  const btn = $("#token-renew");
  btn.disabled = true;
  try {
    const t = await api("POST", "api/token/renew");
    renderTokenInfo(t);
    toast(`Token renewed, expires ${fmtDate(t.expire_time)}`);
    return t;
  } catch (e) {
    toast("Token renewal failed: " + e.message, true);
    return null;
  } finally {
    btn.disabled = false;
  }
}

async function showToken() {
  let t;
  try { t = await loadToken(); } catch (e) { toast("Cannot look up the token: " + e.message, true); return; }
  const rows = [
    ["Name", t.display_name || "-"],
    ["Policies", (t.policies || []).join(", ")],
    ["Expires", t.expire_time ? `${fmtDate(t.expire_time)} (in ${fmtDuration(t.ttl)})` : "never"],
    ["Renewable", t.renewable ? "yes" : "no"],
    ["Automatic renewal", !t.auto_renew ? "off" : t.renewable ? "on (below half of the TTL)" : "on, but not applicable to this token"],
    ["Last renewed", t.last_renewed ? fmtDate(t.last_renewed) : "not since the app started"],
    t.last_error ? ["Last error", t.last_error] : null,
  ].filter(Boolean);
  openModal("OpenBao token", [
    el("table", { class: "kv-table token-table" }, el("tbody", {}, rows.map(([k, v]) => el("tr", {}, el("th", {}, k), el("td", {}, v))))),
    cliBlock("Show token details", cli.tokenLookup()),
    cliBlock("Renew the token", cli.tokenRenew(), "Both commands act on the token in BAO_TOKEN, so set it to the token used by this app."),
    t.renewable ? el("div", { class: "btn-row", style: "justify-content:flex-end" },
      el("button", { class: "btn primary", onclick: async (e) => {
        e.target.disabled = true;
        await renewToken();
        await showToken();
      } }, "Renew now")) : null,
  ]);
}

// --------------------------------------------------------------------------
// Init
// --------------------------------------------------------------------------
async function navigateFromHash() {
  const h = parseHash();
  if (!selectMount(h && h.mount)) return;
  const p = h && h.path ? h.path : "";
  if (!p || p.endsWith("/")) { await loadFolder(p); showEmpty(); }
  else await openSecret(p);
}

// --------------------------------------------------------------------------
// PWA and the session of the auth proxy
// --------------------------------------------------------------------------
const RETURN_KEY = "bao-manager.return-hash";

/** Load the page again, so that the proxy can show its login page. */
function signInAgain() {
  // The URL hash does not survive the round trip to the login page.
  try { sessionStorage.setItem(RETURN_KEY, location.hash); } catch (_) { /* storage is blocked */ }
  location.reload();
}

function restoreHash() {
  try {
    const h = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    if (h && !location.hash) history.replaceState(null, "", h);
  } catch (_) { /* storage is blocked */ }
}

function registerServiceWorker() {
  // Needs HTTPS (or localhost). The app works the same without it.
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("Service worker not registered:", e.message));
}

async function init() {
  registerServiceWorker();
  $("#session-login").addEventListener("click", signInAgain);
  $("#modal-close").addEventListener("click", closeModal);
  $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
    if (e.key === "/" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") { e.preventDefault(); $("#filter").focus(); }
  });
  $("#filter").addEventListener("input", () => { renderKeyList(); scheduleSearch(); });
  $("#refresh-btn").addEventListener("click", async () => { await loadFolder(state.folder); scheduleSearch(0, true); if (state.selected) await reloadSecret(); });
  $("#new-btn").addEventListener("click", () => renderEditor("create"));
  $("#mount-select").addEventListener("change", async (e) => {
    selectMount(e.target.value);
    state.selected = null;
    await loadFolder("");
    showEmpty();
  });

  try {
    state.config = await api("GET", "api/config");
    const ab = $("#addr-btn");
    ab.textContent = state.config.cli_addr;
    ab.addEventListener("click", () => copyText(cli.exportAddr(), "export BAO_ADDR copied"));
    $("#token-info").addEventListener("click", showToken);
    $("#token-renew").addEventListener("click", () => renewToken());
    loadToken().catch(() => { /* shown in the top bar */ });
    await loadMounts();
    restoreHash();
    await navigateFromHash();
  } catch (e) {
    $("#main").replaceChildren(el("div", { class: "error-box" }, "Failed to initialise: " + e.message));
  }
}

init();
