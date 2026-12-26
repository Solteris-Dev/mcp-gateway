import { timingSafeEqual } from "node:crypto";
import { randomToken, sha256, type Store } from "./store.js";

// The two ways in that need no outside account:
// - the owner key, typed on the approval page when an app signs in with OAuth;
// - device tokens, pasted into anything that can send an Authorization header.
// Both are 256-bit random values, so a plain hash at rest is enough and guessing online is hopeless.

export const STATIC_PREFIX = "mcpgw_";
/** Device tokens name their upstream, not its URL, so they survive a change of public address. */
export const staticResource = (upstream: string) => `mcp:${upstream}`;

export function newOwnerKey(store: Store): string {
  const key = randomToken(32);
  store.putSetting("owner_key_hash", sha256(key));
  return key;
}

export function verifyOwnerKey(store: Store, key: unknown): boolean {
  const want = store.getSetting("owner_key_hash");
  if (!want || typeof key !== "string" || !key) return false;
  return timingSafeEqual(Buffer.from(sha256(key.trim())), Buffer.from(want));
}

export function newDeviceToken(store: Store, label: string, upstream: string, days: number): string {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(label)) throw new Error("the label must be lowercase letters, digits and dashes");
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error("--days must be 1 to 366");
  const clientId = `device:${label}`;
  if (store.staticTokens().some((t) => t.clientId === clientId && t.resource === staticResource(upstream))) throw new Error(`'${label}' already has a token for ${upstream}; revoke it first or pick another label`);
  const token = STATIC_PREFIX + randomToken(32);
  store.putToken(token, { kind: "static", clientId, scopes: ["mcp"], resource: staticResource(upstream), email: clientId, expiresAt: Math.floor(Date.now() / 1000) + days * 86_400 });
  return token;
}
