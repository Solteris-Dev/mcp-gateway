import type { IncomingHttpHeaders } from "node:http";
import type { ErrorRequestHandler } from "express";
import { ipKeyGenerator } from "express-rate-limit";

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
export function localRequest({ host, origin }: IncomingHttpHeaders): boolean {
  return LOCAL_HOST.test(host ?? "") && (origin === undefined || origin === `http://${host}`);
}

export function jsonRequest(headers: IncomingHttpHeaders): boolean {
  return headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

/** Who a request counts against. One IPv6 customer holds a whole block of addresses, so a block counts as one source. */
export const sourceOf = (ip: string | undefined): string => (ip ? ipKeyGenerator(ip) : "unknown");

/** Last in every app: Express's own error page shows stack traces and install paths. */
export const jsonErrors: ErrorRequestHandler = (err, _req, res, _next) => {
  const status = err?.status >= 400 && err.status < 500 ? Number(err.status) : 500;
  if (status === 500) console.error(err);
  if (res.headersSent) { res.destroy(); return; }
  res.status(status).json({ error: status === 500 ? "server_error" : "invalid_request" });
};

/** Rolling minute. Keep only accepted timestamps and at most maxKeys recently used buckets. */
export function minuteLimit(max: number, maxKeys = 4096) {
  const buckets = new Map<string, number[]>();
  return (key: string) => {
    const now = Date.now();
    const hits = (buckets.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= max) return true;
    hits.push(now);
    buckets.delete(key);
    if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value!);
    buckets.set(key, hits);
    return false;
  };
}

/** Retain the SDK's endpoint-specific policies and key generation, with bounded storage. */
export function oauthStore(maxKeys = 4096) {
  let windowMs: number;
  const buckets = new Map<string, { totalHits: number; resetTime: Date }>();
  return {
    localKeys: true,
    init(options: { windowMs: number }) { windowMs = options.windowMs; },
    increment(key: string) {
      const now = Date.now();
      let entry = buckets.get(key);
      if (!entry || entry.resetTime.getTime() <= now) entry = { totalHits: 0, resetTime: new Date(now + windowMs) };
      entry.totalHits++;
      buckets.delete(key);
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value!);
      buckets.set(key, entry);
      return entry;
    },
    decrement(key: string) { const entry = buckets.get(key); if (entry?.totalHits) entry.totalHits--; },
    resetKey(key: string) { buckets.delete(key); },
  };
}
