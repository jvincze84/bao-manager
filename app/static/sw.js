/* Bao Manager service worker, served as /sw.js so that its scope is the app root.
 *
 * It deliberately caches NOTHING: no API response (secrets), no page, no asset.
 * Its only job is to answer with an offline page when the app cannot be reached.
 * The page is embedded here, because a page fetched at install time could turn
 * out to be the login page of the auth proxy in front of the app.
 */
"use strict";

const page = (head, body) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bao Manager</title>
${head}
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; text-align: center;
         font: 16px/1.5 system-ui, sans-serif; background: #f6f7f9; color: #1c2128; }
  a { display: inline-block; padding: 8px 18px; border-radius: 6px; background: #2f6feb; color: #fff; text-decoration: none; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } }
</style>
</head>
<body><main>${body}</main></body>
</html>`;

const OFFLINE = page(
  '<meta http-equiv="refresh" content="15">',
  "<h1>Bao Manager is unreachable</h1><p>You are offline, or the server does not answer. Retrying every 15 seconds.</p><p><a href=\"\">Retry now</a></p>"
);
const RELOAD = page('<meta http-equiv="refresh" content="0">', "<p>Signing in…</p>");

const htmlResponse = (html, status) => new Response(html, {
  status,
  headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  },
});

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  // Only the app page itself. The API, the assets and the proxy's own URLs
  // (/oauth2/…, login callbacks with a query string) go straight to the network.
  if (req.mode !== "navigate" || req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname !== new URL(self.registration.scope).pathname || url.search) return;
  e.respondWith(openApp(req));
});

async function openApp(req) {
  let res;
  try {
    // Redirects to a login page are passed on to the browser, which follows them.
    res = await fetch(req);
  } catch (_) {
    return htmlResponse(OFFLINE, 503);
  }
  // HTTP basic auth: browsers may not show the password prompt for a response that
  // comes from a service worker. Step aside and load the page again without it;
  // app.js registers the worker again after the login.
  if (res.status === 401 && res.headers.has("WWW-Authenticate")) {
    await self.registration.unregister();
    return htmlResponse(RELOAD, 200);
  }
  return res;
}
