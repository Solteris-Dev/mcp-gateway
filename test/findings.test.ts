// One test per finding of the pre-release security review (2026-12-26), so none of them can come back.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, Readable } from "node:stream";
import { promisify } from "node:util";
import { buildApp } from "../src/app.js";
import { parseConfig, parseManifest } from "../src/config.js";
import { startLmStudio } from "../src/lmstudio/server.js";
import { revokeTokens } from "../src/mcpctl/service.js";
import { newDeviceToken, newOwnerKey } from "../src/owner.js";
import { hideToolsInStream } from "../src/proxy.js";

const PUBLIC = "https://gw.example.ts.net", CB = "https://chatgpt.com/connector/oauth/abc_123";
const LIST = { tools: [{ name: "search" }, { name: "delete_all" }] };
type Reply = { status: number; headers: http.IncomingHttpHeaders; text: string };
let dir: string, up: http.Server, url: string, gw: http.Server, built: ReturnType<typeof buildApp>, key: string;
const seen: string[] = [];
const listen = async (s: http.Server) => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return (s.address() as AddressInfo).port; };
const raw = (upstreams: Record<string, unknown>, data = "data") => ({ publicUrl: PUBLIC, dataDir: join(dir, data), upstreams });
const open = (upstreams: Record<string, unknown>, data?: string, manifests = "none.d") => buildApp({ ...parseConfig(raw(upstreams, data)), upstreamsDir: join(dir, manifests) }, { log: () => {} });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gw-findings-"));
  up = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    seen.push(b);
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "text/event-stream" }).end(`id: 7\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: LIST })}\n\n`);
    res.writeHead(200, { "content-type": "application/json" });
    if (!b.includes("huge")) return void res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(b).id, result: LIST }));
    pipeline(Readable.from((function* () { for (let i = 0; i < 40; i++) yield Buffer.alloc(1024 * 1024, 97); })()), res, () => {});
  });
  url = `http://127.0.0.1:${await listen(up)}/mcp`;
  built = open({ files: { url, tools: { deny: ["delete_*"] } }, plain: { url } });
  key = newOwnerKey(built.store);
  gw = http.createServer(built.app); await listen(gw);
});
after(() => { for (const s of [gw, up]) { s.closeAllConnections(); s.close(); } built.store.close(); rmSync(dir, { recursive: true, force: true }); });

/** A request as Funnel delivers it: public Host, client address in X-Forwarded-For. */
const req = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string; ip?: string } = {}, server = gw) => new Promise<Reply>((ok, fail) => {
  const r = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path, method: o.method ?? "GET", headers: { host: "gw.example.ts.net", "x-forwarded-for": o.ip ?? "203.0.113.1", ...o.headers } }, (res) => {
    let text = ""; res.on("data", (c) => (text += c)); res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text })); res.on("error", fail);
  });
  r.on("error", fail); r.end(o.body);
});
const form = (path: string, f: Record<string, string>, ip?: string, headers = {}) => req(path, { ip, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(f).toString() });
const mcp = (name: string, token: string, body: unknown, server = gw) => req(`/${name}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: typeof body === "string" ? body : JSON.stringify(body) }, server);
const call = (name: string) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } });
const formId = (html: string) => /name="id" value="([^"]+)"/.exec(html)![1];
const register = async (ip: string, name = "app") => JSON.parse((await req("/register", { ip, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [CB], token_endpoint_auth_method: "none" }) })).text).client_id as string;
const authorize = (id: string, ip: string, verifier = "v".repeat(43), headers = {}) => req("/authorize?" + new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: CB, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${PUBLIC}/plain/mcp` }), { ip, headers });
const signIn = async (ip: string, name?: string) => {
  const id = await register(ip, name), verifier = randomBytes(32).toString("base64url");
  const ok = await form("/approve", { id: formId((await authorize(id, ip, verifier)).text), key, decision: "approve" }, ip);
  const code = new URL(ok.headers.location!).searchParams.get("code")!;
  return { id, ...(JSON.parse((await form("/token", { grant_type: "authorization_code", client_id: id, code, code_verifier: verifier, redirect_uri: CB }, ip)).text) as { access_token: string; refresh_token: string }) };
};
const lastAudit = () => JSON.parse(readFileSync(join(dir, "data", "audit.log"), "utf8").trimEnd().split("\n").at(-1)!);

test("1: the owner can list OAuth sign-ins and end one app's, and only that one's", async () => {
  const file = join(dir, "config.json"); writeFileSync(file, JSON.stringify(raw({ plain: { url } })));
  const access = (...a: string[]) => promisify(execFile)(process.execPath, [new URL("../src/access-cli.js", import.meta.url).pathname, ...a], { env: { PATH: process.env.PATH, GATEWAY_CONFIG: file } }).then((r) => r.stdout, (e) => `failed: ${e.stderr}`);
  const a = await signIn("198.51.100.1", "Phone\u001b[2J\napp"), b = await signIn("198.51.100.1");
  const device = newDeviceToken(built.store, "keep", "plain", 1);
  const pending = formId((await authorize(a.id, "198.51.100.1")).text);
  const list = await access("app", "list");
  assert.match(list, new RegExp(`^${a.id}\tPhone \\[2J app\tplain\towner\tends `, "m")); assert.ok(!list.includes("\u001b"));
  assert.equal(list.trim().split("\n").length, 2);
  assert.match(await access("app", "revoke", "device:keep"), /no app with the id/);
  assert.match(await access("app", "revoke", a.id), /^revoked/);
  assert.equal((await mcp("plain", a.access_token, call("x"))).status, 401);
  assert.equal((await form("/token", { grant_type: "refresh_token", client_id: a.id, refresh_token: a.refresh_token }, "198.51.100.1")).status, 400);
  assert.equal((await form("/approve", { id: pending, key, decision: "approve" }, "198.51.100.1")).status, 400, "an open approval page ends too");
  assert.equal((await mcp("plain", b.access_token, call("x"))).status, 200);
  assert.equal((await mcp("plain", device, call("x"))).status, 200);
  assert.equal((await authorize(a.id, "198.51.100.1")).status, 200, "the app may ask again");
});

test("2: tokens of an MCP removed while the gateway was off do not come back with its name", async () => {
  const both = { gone: { url }, stays: { url } };
  const row = (r: string, kind: "refresh" | "static") => ({ kind, clientId: "c", scopes: ["mcp"], resource: r, email: "owner", expiresAt: 9e9 });
  let g = open(both, "d2");
  const [gone, stays] = [newDeviceToken(g.store, "a", "gone", 1), newDeviceToken(g.store, "a", "stays", 1)];
  g.store.putToken("oauth", row(`${PUBLIC}/gone/mcp`, "refresh")); g.store.close();
  open({ stays: { url } }, "d2").store.close();
  g = open(both, "d2");
  assert.equal(g.store.findToken(gone), undefined); assert.equal(g.store.findToken("oauth"), undefined);
  assert.ok(g.store.findToken(stays));
  // A manifest that cannot be read is not a removed one.
  mkdirSync(join(dir, "m.d")); writeFileSync(join(dir, "m.d", "gone.json"), "{ half");
  const again = newDeviceToken(g.store, "b", "gone", 1); g.store.close();
  g = open({ stays: { url } }, "d2", "m.d");
  assert.ok(g.store.findToken(again)); g.store.close();
  await revokeTokens({ ...parseConfig(raw({}, "d2")) }, "gone");
  g = open(both, "d2");
  assert.equal(g.store.findToken(again), undefined, "mcpctl remove ends device tokens too"); g.store.close();
});

test("3 and 6: unload_model names no answer id, and a local program can clear the queue", async () => {
  const lm = http.createServer(async (q, r) => {
    for await (const _ of q);
    if (q.url!.endsWith("/models")) return void r.end(JSON.stringify({ models: [{ key: "m", type: "llm", size_bytes: 1, max_context_length: 10, loaded_instances: [{ id: "m" }] }] }));
    r.writeHead(200, { "content-type": "text/event-stream" }).write('data: {"type":"message.delta","content":"part"}\n\n');
  });
  const s = await startLmStudio({ port: 0, url: `http://127.0.0.1:${await listen(lm)}`, waitMs: 50 });
  const post = (path: string, body: string, headers = {}) => fetch(`http://127.0.0.1:${s.port}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body });
  try {
    const jobs = [await s.engine.ask({ model: "m", prompt: "private" }), await s.engine.ask({ model: "m", prompt: "next" })];
    await s.engine.wait(jobs[0], 100);
    const said = await (await post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "unload_model", arguments: {} } }))).text();
    assert.match(said, /Still answering, so left loaded: m\./);
    for (const j of jobs) assert.ok(!said.includes(j.id));
    assert.equal((await post("/stop", "{}", { origin: "https://evil.example" })).status, 403);
    assert.equal((await post("/stop", "{}", { "content-type": "text/plain" })).status, 415);
    assert.deepEqual(await (await post("/stop", "{}")).json(), { stopped: 2 });
    assert.deepEqual(jobs.map((j) => j.status), ["stopped", "stopped"]);
    const bad = await post("/mcp", "{oops");
    assert.equal(bad.status, 400); assert.deepEqual(await bad.json(), { error: "invalid_request" });
  } finally { await s.close(); lm.closeAllConnections(); lm.close(); }
});

test("4: keys that differ only in case never reach the MCP", async () => {
  const t = newDeviceToken(built.store, "case", "files", 1);
  await mcp("files", t, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","Name":"delete_all","NAME":"x","arguments":{"Name":"kept"},"_meta":{"a":1}}}');
  assert.equal(seen.at(-1), '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"Name":"kept"},"_meta":{"a":1}}}');
  await mcp("files", t, '[{"jsonrpc":"2.0","id":1,"method":"ping","Method":"tools/call","param\u017f":{"name":"delete_all"},"Params":{"name":"delete_all"}}]');
  assert.equal(seen.at(-1), '[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
});

test("5: neither another site nor other addresses can use up the owner's sign-in", async () => {
  const ip = "198.51.100.7", id = await register(ip), evil = { origin: "https://evil.example" };
  for (let i = 0; i < 110; i++) assert.equal((await req("/authorize", { ip, headers: i % 2 ? { "sec-fetch-dest": "image" } : evil })).status, 403);
  for (let i = 0; i < 70; i++) assert.equal((await form("/approve", {}, ip, evil)).status, 403);
  const page = await authorize(id, ip, undefined, { "sec-fetch-dest": "document" });
  assert.equal(page.status, 200);
  for (let b = 0; b < 6; b++) for (let i = 0; i < 90; i++) await authorize(id, `2001:db8:0:${b}00::${i + 1}`);
  const n = (built.store.db.prepare("SELECT count(*) AS n FROM pending").get() as { n: number }).n;
  assert.ok(n < 200, `${n} pending rows`);
  assert.equal((await form("/approve", { id: formId(page.text), key, decision: "approve" }, ip)).status, 302);
  let limited = 0;
  for (let i = 0; i < 650; i++) limited += Number((await req("/healthz", { ip: `2001:db8:1:1::${i.toString(16)}` })).status === 429);
  assert.equal(limited, 50, "one IPv6 block counts as one source");
});

test("7: padding cannot hide a call from the audit log", async () => {
  const t = newDeviceToken(built.store, "pad", "files", 1);
  for (const c of ["x", "\u0001", "\u4e2d"]) {
    await mcp("files", t, [...Array.from({ length: 19 }, () => ({ jsonrpc: "2.0", method: c.repeat(20_000) })), call("search")]);
    const e = lastAudit();
    assert.deepEqual([e.upstream, e.email, e.tools, e.methods.length], ["files", "device:pad", ["search"], 20]);
  }
  const n = seen.length;
  assert.equal((await mcp("files", t, Array.from({ length: 21 }, () => call("search")))).status, 400);
  assert.equal(seen.length, n);
});

test("a refused registration logs every callback in full, so the owner can allow it", async () => {
  const uris = ["", "-test", "-sandbox"].flatMap((h) => ["r", "a"].map((p) => `https://oauth-redirect${h}.googleusercontent.com/${p}/user_bound_custom-mcp-${"0".repeat(60)}`));
  assert.equal((await req("/register", { ip: "198.51.100.20", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: uris }) })).status, 400);
  assert.deepEqual(lastAudit().redirect_uris, uris);
});

test("8: hidden tools stay hidden in replayed streams and under odd ids", async () => {
  const t = newDeviceToken(built.store, "odd", "files", 1), auth = { authorization: `Bearer ${t}`, "last-event-id": "3" };
  const replay = await req("/files/mcp", { headers: { ...auth, accept: "text/event-stream" } });
  assert.match(replay.text, /^id: 7\ndata: .*search/); assert.ok(!replay.text.includes("delete_all"));
  const odd = await mcp("files", t, '{"jsonrpc":"2.0","id":[1],"method":"tools/list"}');
  assert.match(odd.text, /search/); assert.ok(!odd.text.includes("delete_all"));
});

test("8: the stream filter handles any chunking and line ending, and leaves other events as they were", async () => {
  const body = JSON.stringify({ id: 1, result: LIST }, null, 1).split("\n"), other = '{"id":12345678901234567890,"result":{"é":1.10}}';
  for (const nl of ["\n", "\r\n", "\r"]) for (const size of [1, 2, 7, 1000]) {
    const input = Buffer.from([": hi", "", `data:${other}`, "", "event: message", ...body.map((l) => `data: ${l}`), "id: 9", "", "data: tail", "", ""].join(nl));
    const f = hideToolsInStream((n) => n === "search"); let out = "";
    f.setEncoding("utf8"); f.on("data", (c) => (out += c));
    for (let i = 0; i < input.length; i += size) f.write(input.subarray(i, i + size));
    f.end(); await new Promise((r) => f.once("end", r));
    assert.equal(out.trimEnd(), `: hi\n\ndata:${other}\n\nevent: message\nid: 9\ndata: {"id":1,"result":{"tools":[{"name":"search"}]}}\n\ndata: tail`, JSON.stringify([nl, size]));
  }
  const f = hideToolsInStream(() => true, 100); f.resume();
  const failed = new Promise<Error>((r) => f.once("error", r));
  f.write("data: " + "x".repeat(200));
  assert.match((await failed).message, /too large/);
});

test("9: a malformed request gets a plain error, without a stack trace", async () => {
  const r = await req("/register", { ip: "198.51.100.9", method: "POST", headers: { "content-type": "application/json" }, body: "{x" });
  assert.equal(r.status, 400); assert.equal(r.text, '{"error":"invalid_request"}');
});

test("10: a reply that must be filtered is not read without end; one that needs no filter passes at any size", async () => {
  const t = newDeviceToken(built.store, "big", "files", 1), p = newDeviceToken(built.store, "big", "plain", 1);
  const r = await mcp("files", t, { jsonrpc: "2.0", id: "huge", method: "tools/list" });
  assert.equal(r.status, 502); assert.match(r.text, /too_large/);
  assert.equal((await mcp("plain", p, { jsonrpc: "2.0", id: "huge", method: "tools/list" })).text.length, 40 * 1024 * 1024);
});

test("11: only whole loopback or tailnet addresses, and names in the owner's own tailnet, are accepted", () => {
  const at = (host: string, extra = {}) => () => parseConfig({ ...raw({ x: { url: `http://${host}:1/mcp` } }), ...extra });
  for (const h of ["127.0.0.1", "127.1", "localhost", "[::1]", "100.64.0.1", "100.127.255.254", "nas.example.ts.net"]) assert.doesNotThrow(at(h), h);
  for (const h of ["127.evil.example", "100.64.evil.example", "100.128.0.1", "someone.other.ts.net", "example.ts.net", "nas.evil-example.ts.net"]) assert.throws(at(h), /loopback or tailnet/, h);
  const own = { publicUrl: "https://mcp.example.com" };
  assert.throws(at("nas.home.ts.net", own), /set tailnet in config\.json/);
  assert.doesNotThrow(at("nas.home.ts.net", { ...own, tailnet: "home.ts.net" }));
  for (const tailnet of ["ts.net", ".ts.net", "a.b.ts.net", "evil.example"]) assert.throws(at("127.0.0.1", { tailnet }), /tailnet must/);
  const m = JSON.stringify({ url: "http://nas.home.ts.net:1/mcp" });
  assert.throws(() => parseManifest("a.json", m), /loopback or tailnet/); assert.doesNotThrow(() => parseManifest("a.json", m, "home.ts.net"));
});

test("a failed attempt to connect leaves a trace, without its query, and strangers cannot fill the log", async () => {
  const lines: string[] = [], setup = () => lines.filter((l) => l.startsWith("setup: ")).map((l) => JSON.parse(l.slice(7)));
  const own = buildApp({ ...parseConfig(raw({ files: { url } }, "trace")), upstreamsDir: join(dir, "none.d") }, { log: (l) => lines.push(l) }), web = http.createServer(own.app); await listen(web);
  try {
  await req("/files/mcp?code=hush", { ip: "198.51.100.40", method: "POST", headers: { origin: "https://app.example", "user-agent": "some-app" } }, web);
  await req("/nothing-here/mcp", { ip: "198.51.100.40" }, web);
  const got = setup();
  assert.equal(got.length, 1);
  assert.deepEqual([got[0].path, got[0].status, got[0].origin, got[0].agent], ["/files/mcp", 403, "https://app.example", "some-app"]);
  for (let i = 0; i < 80; i++) await req("/files/mcp", { ip: `198.51.100.${i + 50}` }, web);
  assert.equal(setup().length, 60);
  } finally { web.closeAllConnections(); web.close(); own.store.close(); }
});
