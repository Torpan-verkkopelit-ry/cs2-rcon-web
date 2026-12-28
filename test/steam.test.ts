import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../src/db";
import { createApp } from "../src/app";
import { ensureInitialAdmin } from "../src/auth";
import { parseProfileName, steamIdFromAssertion, usernameFromSteam } from "../src/steam";

// A fake steamcommunity.com: answers check_authentication and profile XML.
let steam: Server;
let steamUrl: string;
let server: Server;
let base: string;
let steamUp = true;
const names: Record<string, string> = {
  "76561198000000001": "Player <One>",
  "76561198000000002": "Admin Two",
};

before(async () => {
  steam = http.createServer((req, res) => {
    if (!steamUp) return req.socket.destroy();
    if (req.method === "POST" && req.url === "/openid/login") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const p = new URLSearchParams(body);
        const valid = p.get("openid.mode") === "check_authentication" && p.get("openid.sig") === "good";
        res.end(`ns:http://specs.openid.net/auth/2.0\nis_valid:${valid}\n`);
      });
      return;
    }
    const m = /^\/profiles\/(\d+)\/\?xml=1$/.exec(req.url ?? "");
    if (m && names[m[1]]) return res.end(`<?xml version="1.0"?><profile><steamID64>${m[1]}</steamID64><steamID><![CDATA[${names[m[1]]}]]></steamID></profile>`);
    res.statusCode = 404;
    res.end();
  }).listen(0);
  await new Promise((r) => steam.once("listening", r));
  steamUrl = `http://127.0.0.1:${(steam.address() as AddressInfo).port}`;

  const db = openDb(":memory:");
  ensureInitialAdmin(db, "admin", "adminpass1");
  server = createApp(db, {
    steam: { enabled: true, openIdUrl: `${steamUrl}/openid/login`, profileUrl: `${steamUrl}/profiles/` },
  }).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  steam.close();
});

async function call(method: string, path: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, json: (await res.json()) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] };
}

async function login(username: string, password: string) {
  const r = await call("POST", "/api/auth/login", { username, password });
  assert.equal(r.status, 200);
  return r.cookie!;
}

function cookieFrom(res: Response, name: string): string | undefined {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);
}

/** Runs the whole browser round trip through the fake Steam. Returns where the app sent the browser. */
async function steamLogin(steamId: string, opts: { sig?: string; session?: string; link?: boolean; tamper?: (q: URLSearchParams) => void } = {}) {
  const start = await fetch(`${base}/api/auth/steam${opts.link ? "?link=1" : ""}`, {
    redirect: "manual",
    headers: opts.session ? { Cookie: opts.session } : {},
  });
  assert.equal(start.status, 302);
  const toSteam = new URL(start.headers.get("location")!, base);
  if (toSteam.origin !== steamUrl) return { location: toSteam.pathname + toSteam.search + toSteam.hash, session: undefined };
  const stateCookie = cookieFrom(start, "cs2rcon_steam_state")!;
  const returnTo = toSteam.searchParams.get("openid.return_to")!;
  assert.equal(toSteam.searchParams.get("openid.realm"), base);

  const q = new URLSearchParams({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": `${steamUrl}/openid/login`,
    "openid.claimed_id": `https://steamcommunity.com/openid/id/${steamId}`,
    "openid.identity": `https://steamcommunity.com/openid/id/${steamId}`,
    "openid.return_to": returnTo,
    "openid.response_nonce": "2026-12-28T12:00:00Zabc",
    "openid.assoc_handle": "1234567890",
    "openid.signed": "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
    "openid.sig": opts.sig ?? "good",
  });
  opts.tamper?.(q);
  const back = await fetch(`${returnTo}&${q}`, { redirect: "manual", headers: { Cookie: stateCookie } });
  assert.equal(back.status, 302);
  return { location: back.headers.get("location")!, session: cookieFrom(back, "cs2rcon_session") };
}

test("assertion checks reject unsigned or mismatched replies", () => {
  const rt = "http://x/api/auth/steam/return?state=a";
  const q: Record<string, string> = {
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": "https://steamcommunity.com/openid/login",
    "openid.claimed_id": "https://steamcommunity.com/openid/id/76561198000000001",
    "openid.identity": "https://steamcommunity.com/openid/id/76561198000000001",
    "openid.return_to": rt,
    "openid.signed": "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
  };
  assert.equal(steamIdFromAssertion(q, rt), "76561198000000001");
  assert.equal(steamIdFromAssertion(q, rt + "x"), null);
  assert.equal(steamIdFromAssertion({ ...q, "openid.signed": "op_endpoint,return_to" }, rt), null);
  assert.equal(steamIdFromAssertion({ ...q, "openid.op_endpoint": "https://evil.example/openid/login" }, rt), null);
  const other = "https://evil.example/openid/id/76561198000000001";
  assert.equal(steamIdFromAssertion({ ...q, "openid.claimed_id": other, "openid.identity": other }, rt), null);
});

test("profile names and usernames", () => {
  assert.equal(parseProfileName("<profile><steamID><![CDATA[ Hëllo wörld ]]></steamID></profile>"), "Hëllo wörld");
  assert.equal(parseProfileName("<profile><steamID>plain</steamID></profile>"), "plain");
  assert.equal(parseProfileName("<response><error>nope</error></response>"), null);
  const none = () => false;
  assert.equal(usernameFromSteam("Hëllo wörld!", "76561198000000001", none), "Hello_world");
  assert.equal(usernameFromSteam("★", "76561198000123456", none), "steam-123456");
  assert.equal(usernameFromSteam(null, "76561198000123456", none), "steam-123456");
  assert.equal(usernameFromSteam("admin", "1", (u) => u === "admin" || u === "admin-2"), "admin-3");
});

test("login page learns Steam login is on", async () => {
  assert.deepEqual((await call("GET", "/api/auth/config")).json, { steam: true });
});

test("new Steam user waits for approval, then logs in", async () => {
  const first = await steamLogin("76561198000000001");
  assert.equal(first.location, "/?steam=pending");
  assert.equal(first.session, undefined);
  // Asking again doesn't make a second account.
  assert.equal((await steamLogin("76561198000000001")).location, "/?steam=pending");

  const admin = await login("admin", "adminpass1");
  const { users } = (await call("GET", "/api/users", undefined, admin)).json;
  const pending = users.filter((u: any) => u.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].username, "Player_One");
  assert.equal(pending[0].steam_name, "Player <One>");
  assert.equal(pending[0].steam_id, "76561198000000001");

  assert.equal((await call("PATCH", `/api/users/${pending[0].id}`, { status: "pending" }, admin)).status, 400);
  assert.equal((await call("PATCH", `/api/users/${pending[0].id}`, { status: "active", role: "operator" }, admin)).status, 200);

  const ok = await steamLogin("76561198000000001");
  assert.equal(ok.location, "/");
  const me = (await call("GET", "/api/auth/me", undefined, ok.session)).json.user;
  assert.equal(me.username, "Player_One");
  assert.equal(me.role, "operator");
  assert.equal(me.has_password, false);
  // A Steam-only account has no password to log in with.
  assert.equal((await call("POST", "/api/auth/login", { username: "Player_One", password: "" })).status, 401);
  assert.equal((await call("POST", "/api/auth/steam/unlink", {}, ok.session)).status, 400);

  // Rejecting ends the session and blocks future logins.
  assert.equal((await call("PATCH", `/api/users/${me.id}`, { status: "rejected" }, admin)).status, 200);
  assert.equal((await call("GET", "/api/auth/me", undefined, ok.session)).status, 401);
  assert.equal((await steamLogin("76561198000000001")).location, "/?steam=rejected");
});

test("pending accounts cannot use a password either", async () => {
  await steamLogin("76561198000000003");
  const admin = await login("admin", "adminpass1");
  const { users } = (await call("GET", "/api/users", undefined, admin)).json;
  const u = users.find((x: any) => x.steam_id === "76561198000000003");
  assert.equal(u.username, "steam-000003");
  await call("PATCH", `/api/users/${u.id}`, { password: "longenough1" }, admin);
  const r = await call("POST", "/api/auth/login", { username: u.username, password: "longenough1" });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /waiting/);
});

test("forged, replayed or cross-browser replies are refused", async () => {
  assert.equal((await steamLogin("76561198000000004", { sig: "forged" })).location, "/?steam=error");
  assert.equal(
    (await steamLogin("76561198000000004", { tamper: (q) => q.set("openid.return_to", "http://elsewhere/") })).location,
    "/?steam=error",
  );

  // Reply without the browser's state cookie (login CSRF).
  const start = await fetch(`${base}/api/auth/steam`, { redirect: "manual" });
  const returnTo = new URL(start.headers.get("location")!).searchParams.get("openid.return_to")!;
  const back = await fetch(returnTo, { redirect: "manual" });
  assert.equal(back.headers.get("location"), "/?steam=error");
  // The state was used up, so even with the cookie it fails now.
  const again = await fetch(returnTo, { redirect: "manual", headers: { Cookie: cookieFrom(start, "cs2rcon_steam_state")! } });
  assert.equal(again.headers.get("location"), "/?steam=error");
});

test("Steam being unreachable is reported", async () => {
  steamUp = false;
  try {
    assert.equal((await steamLogin("76561198000000005")).location, "/?steam=unreachable");
  } finally {
    steamUp = true;
  }
});

test("existing user links Steam and then logs in with it", async () => {
  const admin = await login("admin", "adminpass1");
  assert.equal((await steamLogin("76561198000000002", { link: true })).location, "/?steam=error"); // not logged in
  assert.equal((await steamLogin("76561198000000002", { link: true, session: admin })).location, "/?steam=linked#account");
  const me = (await call("GET", "/api/auth/me", undefined, admin)).json.user;
  assert.equal(me.steam_id, "76561198000000002");
  assert.equal(me.steam_name, "Admin Two");

  const viaSteam = await steamLogin("76561198000000002");
  assert.equal(viaSteam.location, "/");
  assert.equal((await call("GET", "/api/auth/me", undefined, viaSteam.session)).json.user.username, "admin");

  // Someone else's Steam account can't be linked.
  assert.equal((await steamLogin("76561198000000001", { link: true, session: admin })).location, "/?steam=taken#account");

  assert.equal((await call("POST", "/api/auth/steam/unlink", {}, admin)).status, 200);
  assert.equal((await steamLogin("76561198000000002")).location, "/?steam=pending");
});

test("Steam login is off unless enabled", async () => {
  const db = openDb(":memory:");
  const off = createApp(db).listen(0);
  await new Promise((r) => off.once("listening", r));
  try {
    const url = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
    assert.deepEqual(await (await fetch(`${url}/api/auth/config`)).json(), { steam: false });
    const res = await fetch(`${url}/api/auth/steam`, { redirect: "manual" });
    assert.equal(res.headers.get("location"), "/?steam=disabled");
  } finally {
    off.close();
  }
});
