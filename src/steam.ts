// Steam login through Steam's OpenID 2.0 provider. The browser is sent to Steam and back;
// this server only needs to reach steamcommunity.com to confirm the answer is genuine.

export const STEAM_OPENID_URL = "https://steamcommunity.com/openid/login";
export const STEAM_PROFILE_URL = "https://steamcommunity.com/profiles/";

const OPENID_NS = "http://specs.openid.net/auth/2.0";
const IDENTIFIER_SELECT = "http://specs.openid.net/auth/2.0/identifier_select";
const CLAIMED_ID = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/;

export interface SteamOptions {
  /** OpenID endpoint; tests point this at a local fake. */
  openIdUrl?: string;
  /** Base URL of public profiles (`<base><steamid>/?xml=1`). */
  profileUrl?: string;
}

/** URL that sends the browser to Steam's login page and back to returnTo. */
export function steamLoginUrl(returnTo: string, realm: string, openIdUrl = STEAM_OPENID_URL): string {
  const params = new URLSearchParams({
    "openid.ns": OPENID_NS,
    "openid.mode": "checkid_setup",
    "openid.return_to": returnTo,
    "openid.realm": realm,
    "openid.identity": IDENTIFIER_SELECT,
    "openid.claimed_id": IDENTIFIER_SELECT,
  });
  return `${openIdUrl}?${params}`;
}

/**
 * Checks the fields of Steam's reply that don't need the network.
 * Returns the 64-bit SteamID, or null if the reply isn't a usable positive assertion.
 */
export function steamIdFromAssertion(query: Record<string, unknown>, expectedReturnTo: string, openIdUrl = STEAM_OPENID_URL): string | null {
  if (query["openid.ns"] !== OPENID_NS || query["openid.mode"] !== "id_res") return null;
  if (query["openid.op_endpoint"] !== openIdUrl) return null;
  if (query["openid.return_to"] !== expectedReturnTo) return null;
  const claimed = query["openid.claimed_id"];
  if (typeof claimed !== "string" || query["openid.identity"] !== claimed) return null;
  // Steam must have signed the fields we rely on, or an attacker could swap them.
  const signed = typeof query["openid.signed"] === "string" ? query["openid.signed"].split(",") : [];
  for (const field of ["op_endpoint", "claimed_id", "identity", "return_to", "response_nonce"]) {
    if (!signed.includes(field)) return null;
  }
  return CLAIMED_ID.exec(claimed)?.[1] ?? null;
}

/** Asks Steam whether the signed reply really came from it. */
export async function verifyWithSteam(query: Record<string, unknown>, openIdUrl = STEAM_OPENID_URL): Promise<boolean> {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (key.startsWith("openid.") && typeof value === "string") body.set(key, value);
  }
  body.set("openid.mode", "check_authentication");
  const res = await fetch(openIdUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return false;
  return /^is_valid:true$/m.test(await res.text());
}

/** Reads the profile name from Steam's public profile XML (`?xml=1`). */
export function parseProfileName(xml: string): string | null {
  const m = /<steamID>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))\s*<\/steamID>/.exec(xml);
  const name = (m?.[1] ?? m?.[2] ?? "").trim();
  return name || null;
}

/** Best effort: the player's Steam name, or null if Steam doesn't answer. Needs no API key. */
export async function fetchProfileName(steamId: string, profileUrl = STEAM_PROFILE_URL): Promise<string | null> {
  try {
    const res = await fetch(`${profileUrl}${steamId}/?xml=1`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    return parseProfileName(await res.text());
  } catch {
    return null;
  }
}

/** A username (2-32 of A-Z a-z 0-9 _ . -) made from the Steam name, unique per taken(). */
export function usernameFromSteam(name: string | null, steamId: string, taken: (username: string) => boolean): string {
  let base = (name ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // drop accents: é -> e
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28);
  if (base.length < 2) base = `steam-${steamId.slice(-6)}`;
  if (!taken(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!taken(candidate)) return candidate;
  }
}
