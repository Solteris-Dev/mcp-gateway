import express from "express";
import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { Config } from "./config.js";
import { jsonErrors, localRequest, minuteLimit, oauthStore, sourceOf } from "./requests.js";
import { Registry } from "./registry.js";
import { Store } from "./store.js";
import { GatewayProvider } from "./provider.js";
import { upstreamRouter } from "./proxy.js";
import { staticResource } from "./owner.js";
import type { Router } from "express";

/** Outside text in the log is cut short, so one request can neither crowd out its own account and tool nor fill the file. */
function clip(v: unknown, item = 100): unknown {
  if (typeof v === "string") { const s = v.replace(/\p{C}/gu, "?"); return s.length > 200 ? `${s.slice(0, 200)}...` : s; }
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => { const s = clip(x); return typeof s === "string" && s.length > item ? `${s.slice(0, item)}...` : s; });
  return v;
}

export function buildApp(cfg: Config, opts: { fetchImpl?: typeof fetch; watch?: boolean; log?: (msg: string) => void } = {}) {
  const store = new Store(cfg.dataDir);
  const auditPath = join(cfg.dataDir, "audit.log");
  const audit = (e: Record<string, unknown>) => {
    try {
      const ts = new Date().toISOString();
      let line = JSON.stringify({ ts, ...Object.fromEntries(Object.entries(e).map(([k, v]) => [k, clip(v, k === "redirect_uris" ? 200 : 100)])) }) + "\n";
      if (Buffer.byteLength(line) > 16_384) line = JSON.stringify({ ts, event: e.event, upstream: e.upstream, email: e.email, denied: clip(e.denied), truncated: true }) + "\n";
      const size = statSync(auditPath, { throwIfNoEntry: false })?.size ?? 0;
      if (size + Buffer.byteLength(line) > 8 * 1024 * 1024) renameSync(auditPath, auditPath + ".1");
      appendFileSync(auditPath, line, { mode: 0o600 });
    } catch { /* never block a request on logging */ }
  };
  const registry = new Registry(cfg.upstreams, {
    dir: cfg.upstreamsDir, tailnet: cfg.tailnet, log: opts.log,
    onRemoved: (names) => { for (const n of names) { store.revokeResource(provider.resourceUrl(n)); store.revokeResource(staticResource(n)); } },
    onChange: (r) => audit({ event: "upstreams_reload", added: r.added, changed: r.changed, removed: r.removed }),
  });
  const provider: GatewayProvider = new GatewayProvider(cfg, store, audit, registry);
  // An MCP taken out while the gateway was off. If any manifest could not be read, its name may only seem to be gone.
  if (registry.complete) {
    const gone = store.keepResources(registry.names().flatMap((n) => [provider.resourceUrl(n), staticResource(n)]));
    if (gone.length) audit({ event: "tokens_dropped", resources: gone });
  }
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  const issuer = new URL(cfg.publicUrl);
  const apps = new Set(cfg.allowedRedirectUris.map((u) => new URL(u).origin)); // their servers may name themselves on MCP calls
  const traffic = minuteLimit(600), forms = minuteLimit(60);
  // Why an app could not connect: requests it makes before it has a token, and those refused, would otherwise leave no
  // trace. Not in the audit log, which is for what was let in or turned away at sign-in; capped, as strangers can cause these.
  const noted = minuteLimit(60), log = opts.log ?? ((l: string) => console.log(l));
  app.use((req, res, next) => {
    const path = req.path;
    res.once("finish", () => {
      const setup = path.startsWith("/.well-known/"), known = registry.get(/^\/([a-z0-9-]+)\/mcp$/.exec(path)?.[1] ?? "");
      if (!(setup || ((known || /^\/(register|authorize|token)$/.test(path)) && res.statusCode >= 400)) || noted("all")) return;
      log(`setup: ${JSON.stringify({ http: req.method, path: clip(path), status: res.statusCode, origin: clip(req.headers.origin), agent: clip(req.headers["user-agent"]) })}`);
    });
    next();
  });
  app.use((req, res, next) => {
    const form = /^\/(approve|credentials|google\/callback)\/?$/i.test(req.path);
    const { host, origin } = req.headers;
    if (host !== issuer.host && !localRequest({ host })) { res.status(403).end(); return; }
    if ((form || req.path.endsWith("/mcp")) && origin !== undefined && origin !== issuer.origin && (form || !apps.has(origin))) { res.status(403).end(); return; }
    // Browsers say what a request is for. Sign-in is a page a person opens, never a picture, frame or script on another site.
    // Opening a page by GET never sends an Origin; a script's request does.
    const dest = req.headers["sec-fetch-dest"];
    if (/^\/authorize\/?$/i.test(req.path) && ((dest !== undefined && dest !== "document") || (req.method === "GET" && origin !== undefined))) { res.status(403).end(); return; }
    // Counted last, so what another site makes the owner's browser send cannot use up the owner's own allowance.
    res.set("RateLimit-Limit", form ? "60" : "600");
    if ((form ? forms : traffic)(sourceOf(req.ip))) { res.status(429).json({ error: "rate_limited" }); return; }
    next();
  });
  app.get("/healthz", (_req, res) => { res.json({ ok: true }); });
  const limits = () => ({ rateLimit: { store: oauthStore() } });
  app.use(mcpAuthRouter({
    provider, issuerUrl: issuer, baseUrl: issuer, scopesSupported: ["mcp"], resourceName: "MCP gateway",
    clientRegistrationOptions: limits(), authorizationOptions: limits(), tokenOptions: limits(), revocationOptions: limits(),
  }));
  app.get("/google/callback", provider.handleGoogleCallback);
  app.post("/approve", express.urlencoded({ extended: false, limit: "4kb" }), provider.handleApproval);
  app.post("/credentials", express.urlencoded({ extended: false, limit: "16kb" }), provider.handleCredentials);
  // One router per upstream, built on first use and rebuilt when its manifest changes. A request for a name
  // that is not in the registry (never added, or removed since) falls through to the 404 below.
  const routers = new Map<string, { upstream: object; router: Router }>();
  app.use((req, res, next) => {
    const name = /^(?:\/\.well-known\/oauth-protected-resource)?\/([a-z0-9-]+)\/mcp$/.exec(req.path)?.[1];
    const upstream = name && registry.get(name);
    if (!name || !upstream) { if (name) routers.delete(name); return next(); }
    let hit = routers.get(name);
    if (!hit || hit.upstream !== upstream) {
      hit = { upstream, router: upstreamRouter({ name, upstream, resource: provider.resourceUrl(name), metadataUrl: `${cfg.publicUrl}/.well-known/oauth-protected-resource/${name}/mcp`, publicAuthServer: cfg.publicUrl, verifier: provider, getCredentials: (id) => provider.credentialsFor(id), audit, fetchImpl: opts.fetchImpl }) };
      routers.set(name, hit);
    }
    hit.router(req, res, next);
  });
  app.use((_req, res) => { res.status(404).json({ error: "not_found" }); });
  app.use(jsonErrors);
  const sweeper = setInterval(() => store.sweep(), 60_000); sweeper.unref();
  if (opts.watch) registry.start();
  return { app, store, provider, audit, registry };
}
