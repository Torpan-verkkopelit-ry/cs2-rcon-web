import crypto from "node:crypto";
import { Router, type Request } from "express";
import type { Db } from "../db";
import {
  SESSION_COOKIE,
  readCookie,
  setSessionCookie,
  createSession,
  destroySession,
  destroyUserSessions,
  hashPassword,
  requireUser,
  validatePassword,
  verifyPassword,
} from "../auth";
import {
  STEAM_OPENID_URL,
  type SteamOptions,
  fetchProfileName,
  steamIdFromAssertion,
  steamLoginUrl,
  usernameFromSteam,
  verifyWithSteam,
} from "../steam";

const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const STEAM_STATE_COOKIE = "cs2rcon_steam_state";
const STEAM_STATE_TTL_MS = 10 * 60 * 1000;
// Stops someone with many Steam accounts from filling the approval list.
const MAX_PENDING = 50;

export interface AuthOptions {
  secureCookies: boolean;
  /** Steam login; off unless enabled. */
  steam?: SteamOptions & { enabled: boolean };
  /** Address users open the tool at, e.g. http://10.0.0.5:8080. Defaults to the request's own. */
  publicUrl?: string;
}

interface SteamState {
  returnTo: string;
  linkUserId: number | null;
  expires: number;
}

export function authRoutes(db: Db, opts: AuthOptions): Router {
  const router = Router();
  const failures = new Map<string, { count: number; since: number }>();
  const steamStates = new Map<string, SteamState>();
  const steamEnabled = !!opts.steam?.enabled;
  const openIdUrl = opts.steam?.openIdUrl ?? STEAM_OPENID_URL;

  const origin = (req: Request) => (opts.publicUrl ? opts.publicUrl.replace(/\/+$/, "") : `${req.protocol}://${req.get("host")}`);

  router.get("/config", (_req, res) => {
    res.json({ steam: steamEnabled });
  });

  router.post("/login", (req, res) => {
    const ip = req.ip ?? "unknown";
    const now = Date.now();
    const f = failures.get(ip);
    if (f && now - f.since < FAILURE_WINDOW_MS && f.count >= MAX_FAILURES) {
      return res.status(429).json({ error: "Too many failed logins, try again later" });
    }

    const { username, password } = req.body ?? {};
    const row =
      typeof username === "string"
        ? (db.prepare("SELECT id, password_hash, status FROM users WHERE username = ?").get(username) as
            | { id: number; password_hash: string; status: string }
            | undefined)
        : undefined;

    if (!row || typeof password !== "string" || !verifyPassword(password, row.password_hash)) {
      const entry = f && now - f.since < FAILURE_WINDOW_MS ? f : { count: 0, since: now };
      entry.count++;
      failures.set(ip, entry);
      return res.status(401).json({ error: "Wrong username or password" });
    }

    failures.delete(ip);
    if (row.status === "pending") return res.status(403).json({ error: "Your account is waiting for an admin to approve it" });
    if (row.status !== "active") return res.status(403).json({ error: "An admin has rejected this account" });
    const { token, expiresAt } = createSession(db, row.id);
    setSessionCookie(res, token, expiresAt, opts.secureCookies);
    res.json({ ok: true });
  });

  // Steam login is a pair of browser navigations, so these answer with redirects back to the UI,
  // which reads ?steam=<result> and shows a message.
  router.get("/steam", (req, res) => {
    if (!steamEnabled) return res.redirect("/?steam=disabled");
    const link = req.query.link === "1";
    if (link && !req.user) return res.redirect("/?steam=error");

    const now = Date.now();
    for (const [key, s] of steamStates) if (s.expires < now) steamStates.delete(key);
    if (steamStates.size > 1000) return res.redirect("/?steam=error");

    const state = crypto.randomBytes(16).toString("base64url");
    const base = origin(req);
    const returnTo = `${base}/api/auth/steam/return?state=${state}`;
    steamStates.set(state, { returnTo, linkUserId: link ? req.user!.id : null, expires: now + STEAM_STATE_TTL_MS });
    // Lax, not strict: it has to come back with the redirect from steamcommunity.com.
    res.cookie(STEAM_STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: "lax",
      secure: opts.secureCookies,
      maxAge: STEAM_STATE_TTL_MS,
      path: "/api/auth/steam",
    });
    res.redirect(steamLoginUrl(returnTo, base, openIdUrl));
  });

  router.get("/steam/return", async (req, res) => {
    if (!steamEnabled) return res.redirect("/?steam=disabled");
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const entry = steamStates.get(state);
    steamStates.delete(state);
    res.clearCookie(STEAM_STATE_COOKIE, { path: "/api/auth/steam" });
    // The cookie ties the reply to the browser that started the login, so nobody can log you in as them.
    if (!entry || entry.expires < Date.now() || readCookie(req, STEAM_STATE_COOKIE) !== state) {
      return res.redirect("/?steam=error");
    }
    if (req.query["openid.mode"] === "cancel") return res.redirect(entry.linkUserId ? "/#account" : "/");

    const query = req.query as Record<string, unknown>;
    const steamId = steamIdFromAssertion(query, entry.returnTo, openIdUrl);
    if (!steamId) return res.redirect("/?steam=error");
    try {
      if (!(await verifyWithSteam(query, openIdUrl))) return res.redirect("/?steam=error");
    } catch {
      return res.redirect("/?steam=unreachable");
    }

    const owner = db.prepare("SELECT id, status FROM users WHERE steam_id = ?").get(steamId) as { id: number; status: string } | undefined;

    if (entry.linkUserId !== null) {
      if (owner && owner.id !== entry.linkUserId) return res.redirect("/?steam=taken#account");
      const name = await fetchProfileName(steamId, opts.steam?.profileUrl);
      db.prepare("UPDATE users SET steam_id = ?, steam_name = ? WHERE id = ?").run(steamId, name, entry.linkUserId);
      return res.redirect("/?steam=linked#account");
    }

    if (owner?.status === "active") {
      const name = await fetchProfileName(steamId, opts.steam?.profileUrl);
      if (name) db.prepare("UPDATE users SET steam_name = ? WHERE id = ?").run(name, owner.id);
      const { token, expiresAt } = createSession(db, owner.id);
      setSessionCookie(res, token, expiresAt, opts.secureCookies);
      return res.redirect("/");
    }
    if (owner) return res.redirect(`/?steam=${owner.status}`);

    const { n } = db.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").get() as { n: number };
    if (n >= MAX_PENDING) return res.redirect("/?steam=full");
    const name = await fetchProfileName(steamId, opts.steam?.profileUrl);
    const taken = (u: string) => !!db.prepare("SELECT 1 FROM users WHERE username = ?").get(u);
    const username = usernameFromSteam(name, steamId, taken);
    db.prepare(
      "INSERT INTO users (username, password_hash, role, status, steam_id, steam_name) VALUES (?, '', 'operator', 'pending', ?, ?)",
    ).run(username, steamId, name);
    res.redirect("/?steam=pending");
  });

  router.post("/steam/unlink", requireUser, (req, res) => {
    const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user!.id) as { password_hash: string };
    if (!row.password_hash) {
      return res.status(400).json({ error: "This account has no password, so Steam is the only way to log in. Ask an admin to set a password first." });
    }
    db.prepare("UPDATE users SET steam_id = NULL, steam_name = NULL WHERE id = ?").run(req.user!.id);
    res.json({ ok: true });
  });

  router.post("/logout", (req, res) => {
    if (req.sessionToken) destroySession(db, req.sessionToken);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  router.get("/me", requireUser, (req, res) => {
    const extra = db.prepare("SELECT steam_id, steam_name, password_hash FROM users WHERE id = ?").get(req.user!.id) as {
      steam_id: string | null;
      steam_name: string | null;
      password_hash: string;
    };
    res.json({ user: { ...req.user, steam_id: extra.steam_id, steam_name: extra.steam_name, has_password: !!extra.password_hash } });
  });

  router.post("/password", requireUser, (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};
    const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user!.id) as { password_hash: string };
    if (typeof currentPassword !== "string" || !verifyPassword(currentPassword, row.password_hash)) {
      return res.status(400).json({ error: "Current password is wrong" });
    }
    const problem = validatePassword(newPassword);
    if (problem) return res.status(400).json({ error: problem });
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(newPassword), req.user!.id);
    destroyUserSessions(db, req.user!.id, req.sessionToken);
    res.json({ ok: true });
  });

  return router;
}
