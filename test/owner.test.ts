// Sign-in without Google: the owner-key approval page, and device tokens.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseConfig, redirectAllowed, DEFAULT_REDIRECTS } from "../src/config.js";
import { buildApp } from "../src/app.js";
import { newDeviceToken, newOwnerKey, STATIC_PREFIX } from "../src/owner.js";
import { MAX_PENDING, MAX_UNAPPROVED, sha256, type Store } from "../src/store.js";
import { freePort } from "./host.js";

const CB = "https://chatgpt.com/connector/oauth/abc_123";
let gw: http.Server, upstream: http.Server, base: string, dir: string, store: Store, ownerKey: string, built: ReturnType<typeof buildApp>;
let reached = 0;

before(async () => {
  const [gp, up] = [await freePort(), await freePort()];
  base = `http://127.0.0.1:${gp}`;
  dir = mkdtempSync(join(tmpdir(), "gw-owner-"));
  mkdirSync(join(dir, "upstreams.d"));
  upstream = http.createServer((req, res) => {
    reached++;
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(b).id, result: { tools: [{ name: "a" }, { name: "b" }] } })));
  });
  await new Promise<void>((r) => upstream.listen(up, "127.0.0.1", r));
  const url = `http://127.0.0.1:${up}/mcp`;
  const raw = { publicUrl: base, port: gp, dataDir: join(dir, "data"), upstreams: { one: { url, title: "One <b>", tools: { deny: ["b"] } }, two: { url } } };
  writeFileSync(join(dir, "config.json"), JSON.stringify(raw));
  writeFileSync(join(dir, "upstreams.d", "three.json"), JSON.stringify({ url }));
  built = buildApp({ ...parseConfig(raw), upstreamsDir: join(dir, "upstreams.d") }, { log: () => {} });
  store = built.store;
  ownerKey = newOwnerKey(store);
  gw = built.app.listen(gp, "127.0.0.1") as http.Server;
  await new Promise((r) => gw.once("listening", r));
});
after(() => { gw.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); });

const form = (path: string, fields: Record<string, string>) => fetch(base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual" });
const register = (uris: string[], name = "ChatGPT") => fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none" }) });
const list = (name: string, token: string) => fetch(`${base}/${name}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
const idIn = (html: string) => /name="id" value="([^"]+)"/.exec(html)![1];
async function start(name = "ChatGPT", registered?: { client_id: string }) {
  const client = registered ?? (await (await register([CB], name)).json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "st", resource: `${base}/one/mcp` });
  const page = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  return { client, verifier, page, html: await page.text() };
}

test("approving with the owner key signs an app in, for the one MCP it asked for", async () => {
  const { client, verifier, page, html } = await start("<script>x</script>");
  assert.equal(page.status, 200);
  assert.ok(!html.includes("<script>") && !html.includes("One <b>"), "names from outside are escaped");
  assert.match(html, /chatgpt\.com/);
  const csp = page.headers.get("content-security-policy")!;
  assert.match(csp, /form-action 'self' https:\/\/chatgpt\.com;/); // browsers block the final redirect without it
  assert.match(csp, /frame-ancestors 'none'/);
  const r = await form("/approve", { id: idIn(html), key: ownerKey, decision: "approve" });
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get("location")!);
  assert.equal(back.origin + back.pathname, CB); assert.equal(back.searchParams.get("state"), "st");
  const t = (await (await form("/token", { grant_type: "authorization_code", client_id: client.client_id, code: back.searchParams.get("code")!, code_verifier: verifier, redirect_uri: CB })).json()) as { access_token: string };
  assert.equal((await list("one", t.access_token)).status, 200);
  assert.equal((await list("two", t.access_token)).status, 401);
});

test("a wrong or missing key never yields a code, and each page works once", async () => {
  const { html } = await start();
  const first = idIn(html);
  const bad = await form("/approve", { id: first, key: "nope", decision: "approve" });
  assert.equal(bad.status, 403); assert.equal(bad.headers.get("location"), null);
  const next = idIn(await bad.text());
  assert.equal((await form("/approve", { id: first, key: ownerKey, decision: "approve" })).status, 400, "the first id is spent");
  assert.equal((await form("/approve", { id: next, decision: "approve" })).status, 403);
  assert.equal((await form("/approve", { id: "x".repeat(32), key: ownerKey, decision: "approve" })).status, 400);
});

test("refusing sends the app an error and no code", async () => {
  const { html } = await start();
  const loc = new URL((await form("/approve", { id: idIn(html), decision: "deny" })).headers.get("location")!);
  assert.equal(loc.searchParams.get("error"), "access_denied"); assert.equal(loc.searchParams.get("code"), null);
});

test("the approval step cannot be skipped through the credentials form", async () => {
  const { html } = await start();
  assert.equal((await form("/credentials", { id: idIn(html), username: "a" })).status, 400);
});

test("without an owner key nothing can be approved", async () => {
  const hash = store.getSetting("owner_key_hash")!;
  store.db.exec("DELETE FROM settings");
  try { for (const key of ["", "undefined", ownerKey]) { const s = await start(); assert.equal((await form("/approve", { id: idIn(s.html), key, decision: "approve" })).status, 403); } }
  finally { store.putSetting("owner_key_hash", hash); }
});

test("callback patterns match one plain segment on the same origin and nothing else", async () => {
  const ok = (u: string) => redirectAllowed(DEFAULT_REDIRECTS, u);
  assert.ok(ok(CB)); assert.ok(ok("https://claude.ai/api/mcp/auth_callback"));
  for (const u of ["https://chatgpt.com/connector/oauth/", "https://chatgpt.com/connector/oauth/../../evil", "https://chatgpt.com/connector/oauth/a/b", "https://chatgpt.com/connector/oauth/a?next=https://evil.test", "https://chatgpt.com/connector/oauth/a%2f", "https://chatgpt.com.evil.test/connector/oauth/a", "http://chatgpt.com/connector/oauth/a", "https://claude.ai/api/mcp/auth_callback/x"]) assert.ok(!ok(u), u);
  assert.equal((await register(["https://evil.test/cb"])).status, 400);
  assert.equal((await register([CB, "https://evil.test/cb"])).status, 400);
  const c = { publicUrl: "https://x.test", dataDir: "/tmp/x" };
  for (const u of ["https://*/cb", "https://x.test*", "https://x.test/a*", "https://x.test/*/cb", "*"]) assert.throws(() => parseConfig({ ...c, allowedRedirectUris: [u] }), /allowedRedirectUris/, u);
  parseConfig({ ...c, allowedRedirectUris: ["https://x.test/*", "https://x.test/a/*", "https://x.test/cb"] });
});

test("config: allowedEmails without google is an error, not a silent change of who may sign in", () => {
  assert.throws(() => parseConfig({ publicUrl: "https://x.test", dataDir: "/tmp/x", allowedEmails: ["a@b.c"] }), /only works with google/);
});

test("a device token opens one MCP, keeps its tool policy, and dies on revoke", async () => {
  const token = newDeviceToken(store, "phone", "one", 7);
  const r = await list("one", token);
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name), ["a"]);
  const before = reached;
  assert.equal((await list("two", token)).status, 401);
  assert.equal((await list("one", token + "x")).status, 401);
  assert.equal(reached, before, "refused requests never reach the MCP");
  assert.equal((await form("/token", { grant_type: "refresh_token", client_id: "x", refresh_token: token })).ok, false);
  assert.match(readFileSync(join(dir, "data", "audit.log"), "utf8"), /"email":"device:phone"/);
  const atRest = readFileSync(join(dir, "data", "gateway.db")).toString("latin1") + readFileSync(join(dir, "data", "audit.log"), "utf8");
  assert.ok(!atRest.includes(token) && !atRest.includes(ownerKey), "neither secret is stored readable");
  assert.throws(() => newDeviceToken(store, "phone", "one", 7), /already has a token/);
  assert.equal(store.deleteStatic("device:phone"), 1);
  assert.equal((await list("one", token)).status, 401);
});

test("a device token expires, and removing its MCP ends it for good", async () => {
  const token = newDeviceToken(store, "old", "one", 1);
  store.db.prepare("UPDATE tokens SET expires=1 WHERE hash=?").run(sha256(token));
  assert.equal((await list("one", token)).status, 401);
  const three = newDeviceToken(store, "tv", "three", 1), file = join(dir, "upstreams.d", "three.json"), text = readFileSync(file, "utf8");
  assert.equal((await list("three", three)).status, 200);
  rmSync(file); built.registry.reload();
  writeFileSync(file, text); built.registry.reload();
  assert.equal((await list("three", three)).status, 401);
});

test("clients nobody approved are forgotten after a day; approved ones stay", async () => {
  const stay = await start(), go = await start();
  await form("/approve", { id: idIn(stay.html), key: ownerKey, decision: "approve" });
  store.db.exec("UPDATE clients SET created = created - 90000");
  store.sweep();
  assert.ok(store.getClient(stay.client.client_id)); assert.equal(store.getClient(go.client.client_id), undefined);
});

test("a refresh token used twice ends that sign-in, after ten seconds of grace for apps that double-send", async () => {
  const s = await start();
  const code = new URL((await form("/approve", { id: idIn(s.html), key: ownerKey, decision: "approve" })).headers.get("location")!).searchParams.get("code")!;
  const get = async (f: Record<string, string>) => { const r = await form("/token", { client_id: s.client.client_id, ...f }); return { status: r.status, ...((await r.json()) as { access_token: string; refresh_token: string }) }; };
  const first = await get({ grant_type: "authorization_code", code, code_verifier: s.verifier, redirect_uri: CB });
  const second = await get({ grant_type: "refresh_token", refresh_token: first.refresh_token, resource: `${base}/one/mcp` });
  assert.equal(second.status, 200);
  assert.equal((await list("one", second.access_token)).status, 200);
  const again = () => get({ grant_type: "refresh_token", refresh_token: first.refresh_token });
  assert.equal((await again()).status, 400);
  assert.equal((await list("one", second.access_token)).status, 200, "a quick repeat is only refused");
  store.db.exec("UPDATE tokens SET json = json_set(json, '$.spentAt', json_extract(json, '$.spentAt') - 11) WHERE kind='spent'");
  assert.equal((await again()).status, 400);
  assert.equal((await list("one", second.access_token)).status, 401);
  assert.equal((await get({ grant_type: "refresh_token", refresh_token: second.refresh_token })).status, 400);
});

test("disconnecting an app ends its access and refresh tokens together, and only its own", async () => {
  const signIn = async () => {
    const s = await start();
    const code = new URL((await form("/approve", { id: idIn(s.html), key: ownerKey, decision: "approve" })).headers.get("location")!).searchParams.get("code")!;
    const t = (await (await form("/token", { grant_type: "authorization_code", client_id: s.client.client_id, code, code_verifier: s.verifier, redirect_uri: CB })).json()) as { access_token: string; refresh_token: string };
    return { ...t, id: s.client.client_id };
  };
  const [a, b] = [await signIn(), await signIn()];
  await form("/revoke", { client_id: b.id, token: a.refresh_token });
  assert.equal((await list("one", a.access_token)).status, 200, "another app cannot revoke it");
  await form("/revoke", { client_id: a.id, token: a.refresh_token });
  assert.equal((await list("one", a.access_token)).status, 401);
  assert.equal((await list("one", b.access_token)).status, 200);
});

test("five wrong keys end the request and pending and unapproved row counts are capped", async () => {
  let id = idIn((await start()).html);
  for (let i = 0; i < 4; i++) id = idIn(await (await form("/approve", { id, key: "no", decision: "approve" })).text());
  assert.match(await (await form("/approve", { id, key: "no", decision: "approve" })).text(), /Too many/);
  const log = join(dir, "data", "audit.log"), size = readFileSync(log).length;
  await form("/approve", { id: "x", key: "y", decision: "approve" }); await form("/credentials", { id: "x" });
  assert.equal(readFileSync(log).length, size);
  const count = (t: string) => (store.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  for (let i = 0; i < MAX_UNAPPROVED + 50; i++) store.putClient(`c${i}`, {});
  assert.ok(count("clients") <= MAX_UNAPPROVED + count("approved_clients")); assert.ok(store.getClient(`c${MAX_UNAPPROVED + 49}`));
  for (let i = 0; i < MAX_PENDING + 5; i++) store.putPending({ id: `p${i}`, expiresAt: 9e9 } as never);
  assert.equal(count("pending"), MAX_PENDING);
  store.db.exec("DELETE FROM pending");
  assert.equal(statSync(join(dir, "data", "gateway.db")).mode & 0o077, 0);
});

test("an app that asks for extra scopes gets mcp only", async () => {
  const client = (await (await register([CB])).json()) as { client_id: string }, verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: "mcp offline_access", resource: `${base}/one/mcp` });
  const html = await (await fetch(`${base}/authorize?${q}`, { redirect: "manual" })).text();
  const code = new URL((await form("/approve", { id: idIn(html), key: ownerKey, decision: "approve" })).headers.get("location")!).searchParams.get("code")!;
  const t = (await (await form("/token", { grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier, redirect_uri: CB })).json()) as { scope: string };
  assert.equal(t.scope, "mcp");
});

test("MCP calls may come from an allowed app's origin; forms only from the gateway's own", async () => {
  const token = newDeviceToken(store, "origins", "one", 1);
  const call = async (origin: string) => (await fetch(`${base}/one/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status;
  const post = async (origin: string) => (await fetch(`${base}/approve`, { method: "POST", headers: { origin }, body: new URLSearchParams({ id: "x" }) })).status;
  assert.deepEqual([await call("https://chatgpt.com"), await call(base), await call("https://evil.test"), await call("null")], [200, 200, 403, 403]);
  assert.deepEqual([await post(base), await post("https://chatgpt.com"), await post("null")], [400, 403, 403]);
  store.deleteStatic("device:origins");
});

test("owner consent shows the full callback, MCP address and scope", async () => {
  const { html, page } = await start();
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.ok(html.includes(CB));
  assert.ok(html.includes(`${base}/one/mcp`));
  assert.match(html, /scope.*mcp/i);
});

test("disconnecting one grant keeps a second login by the same registered client", async () => {
  const client = (await (await register([CB])).json()) as { client_id: string };
  const connect = async () => {
    const { html, verifier } = await start("ChatGPT", client);
    const r = await form("/approve", { id: idIn(html), key: ownerKey, decision: "approve" });
    const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
    return await (await form("/token", { grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier, resource: `${base}/one/mcp` })).json() as { access_token: string; refresh_token: string };
  };
  const a = await connect(), b = await connect();
  assert.equal((await form("/revoke", { client_id: client.client_id, token: a.refresh_token })).status, 200);
  assert.equal((await list("one", a.access_token)).status, 401);
  assert.equal((await list("one", b.access_token)).status, 200);
});

test("the access command works against a running gateway", async () => {
  const run = async (...a: string[]) => {
    try { return { code: 0, ...(await promisify(execFile)(process.execPath, [new URL("../src/access-cli.js", import.meta.url).pathname, ...a], { env: { PATH: process.env.PATH, GATEWAY_CONFIG: join(dir, "config.json") } })) }; }
    catch (e) { return e as { code: number; stdout: string; stderr: string }; }
  };
  const made = await run("token", "add", "laptop", "two", "--days", "3");
  const token = made.stdout.trim();
  assert.ok(token.startsWith(STATIC_PREFIX)); assert.ok(!made.stderr.includes(token));
  assert.equal((await list("two", token)).status, 200);
  assert.match((await run("token", "list")).stdout, /^laptop\ttwo\texpires /);
  assert.match((await run("token", "add", "x", "nope")).stderr, /no MCP named 'nope'/);
  assert.equal((await run("token", "add", "x", "two", "--day", "3")).code, 1, "a mistyped flag must not fall back to 90 days");
  assert.equal((await run("token", "revoke", "laptop")).code, 0);
  assert.equal((await list("two", token)).status, 401);
  const key = (await run("owner-key")).stdout.trim();
  const { html } = await start();
  assert.equal((await form("/approve", { id: idIn(html), key: ownerKey, decision: "approve" })).status, 403, "the old key stopped working");
  const again = await start();
  assert.equal((await form("/approve", { id: idIn(again.html), key, decision: "approve" })).status, 302);
});

test("audit rotation keeps one previous file and starts a private JSON-lines file", () => {
  const path = join(dir, "data", "audit.log");
  for (const n of [1, 2]) {
    writeFileSync(path, String(n));
    truncateSync(path, 8 * 1024 * 1024);
    built.audit({ event: "rotation", n });
    assert.equal(JSON.parse(readFileSync(path, "utf8")).n, n);
    assert.equal(readFileSync(path + ".1", "utf8")[0], String(n));
    assert.equal(statSync(path).mode & 0o077, 0);
  }
});

test("health traffic has a separate per-source budget from approval forms", async () => {
  const health = await fetch(base + "/healthz");
  const approval = await form("/approve", {});
  assert.equal(health.headers.get("ratelimit-limit"), "600");
  assert.equal(approval.headers.get("ratelimit-limit"), "60");
});
