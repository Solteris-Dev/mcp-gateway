// The LM Studio tools against a fake LM Studio: no GPU, no real models.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startLmStudio } from "../src/lmstudio/server.js";

interface Fake { loaded: Map<string, string>; calls: { path: string; body: Record<string, unknown> }[]; hold: boolean; chat: (res: http.ServerResponse, body: Record<string, unknown>) => void; dropped: number; running: number; peak: number }
const SIZES: Record<string, number> = { small: 2e9, big: 20e9, big2: 21e9, huge: 40e9 };
let fake: Fake, lm: http.Server, mcp: Awaited<ReturnType<typeof startLmStudio>>, client: Client;
const send = (res: http.ServerResponse, e: { type: string; [k: string]: unknown }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
const answer = (res: http.ServerResponse, text: string, tokens = 5) => {
  for (const c of text) send(res, { type: "message.delta", content: c });
  send(res, { type: "chat.end", result: { response_id: "resp_1", stats: { total_output_tokens: tokens, tokens_per_second: 50 } } }); res.end();
};

beforeEach(async () => {
  fake = { loaded: new Map(), calls: [], hold: false, chat: (res) => answer(res, "héllo"), dropped: 0, running: 0, peak: 0 };
  lm = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const path = req.url!.replace("/api/v1/", ""), body = b ? JSON.parse(b) : {};
    const json = (o: object, code = 200) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
    if (path === "models") return json({ models: [...Object.entries(SIZES).map(([key, size_bytes]) => ({ key, type: "llm", size_bytes, max_context_length: 8192, loaded_instances: [...fake.loaded].filter(([, k]) => k === key).map(([id]) => ({ id, config: { context_length: 8192 } })), capabilities: { reasoning: { allowed_options: ["off", "on"] } } })), { key: "embedder", type: "embedding" }] });
    fake.calls.push({ path, body });
    if (path === "models/load") { fake.loaded.set(`i-${body.model}`, body.model); return json({ instance_id: `i-${body.model}` }); }
    if (path === "models/unload") { fake.loaded.delete(body.instance_id); return json({}); }
    if (body.reasoning === "high") return json({ error: { message: "Supported settings: 'off', 'on'." } }, 400);
    res.writeHead(200, { "content-type": "text/event-stream" });
    fake.peak = Math.max(fake.peak, ++fake.running);
    res.on("close", () => { fake.running--; if (!res.writableEnded) fake.dropped++; });
    if (!fake.hold) fake.chat(res, body); else send(res, { type: "message.delta", content: "part" });
  });
  await new Promise<void>((r) => lm.listen(0, "127.0.0.1", r));
  mcp = await startLmStudio({ port: 0, url: `http://127.0.0.1:${(lm.address() as AddressInfo).port}/`, waitMs: 300, idleMs: 60_000, maxWaiting: 3 });
  client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcp.port}/mcp`)));
});
afterEach(async () => { await client.close(); await mcp.close(); lm.closeAllConnections(); lm.close(); });

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0].text, isError: Boolean(r.isError) };
};
const idIn = (t: string) => /answer_id:? "?([\w-]+)/.exec(t)![1];
const chats = () => fake.calls.filter((c) => c.path === "chat").map((c) => c.body);

test("lists language models only, and answers a question", async () => {
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["list_models", "ask_model", "get_answer", "stop_answer", "unload_model"]);
  const l = await call("list_models");
  assert.match(l.text, /^small \| 2\.0 GB .*not loaded.*off\/on/m); assert.ok(!l.text.includes("embedder"));
  const r = await call("ask_model", { model: "small", prompt: "hi", reasoning: "off" });
  assert.match(r.text, /^héllo\n/);
  assert.equal(chats()[0].integrations, undefined);
});

test("a slow answer comes back as an id, survives a new connection, and can be collected", async () => {
  fake.chat = (res) => setTimeout(() => answer(res, "late"), 500);
  const first = await call("ask_model", { model: "small", prompt: "hi" });
  assert.match(first.text, /Not finished yet/);
  await client.close();
  client = new Client({ name: "t2", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcp.port}/mcp`)));
  assert.match((await call("get_answer", { answer_id: idIn(first.text) })).text, /^late/);
});

test("questions run one at a time, and the queue has an end", async () => {
  fake.hold = true;
  const ids = (await Promise.all([1, 2, 3].map((n) => call("ask_model", { model: "small", prompt: String(n) })))).map((r) => idIn(r.text));
  assert.equal(chats().length, 1); assert.equal(fake.peak, 1);
  const full = await call("ask_model", { model: "small", prompt: "4" });
  assert.ok(full.isError); assert.match(full.text, /already waiting/);
  assert.match((await call("get_answer", { answer_id: ids[2] })).text, /waiting, 2 ahead/);
});

test("stop hangs up on LM Studio, keeps the partial text, and lets the next question run", async () => {
  fake.hold = true;
  const id = idIn((await call("ask_model", { model: "small", prompt: "1" })).text);
  assert.match((await call("stop_answer", { answer_id: id })).text, /^Stopped\.[\s\S]*part/);
  fake.hold = false;
  assert.match((await call("ask_model", { model: "small", prompt: "2" })).text, /^héllo/);
  assert.equal(fake.dropped, 1);
});

test("never unloads what the user loaded; swaps only its own models", async () => {
  fake.loaded.set("mine", "big");
  const r = await call("ask_model", { model: "big2", prompt: "x" });
  assert.match(r.text, /does not fit next to what is loaded or held \(big\)/);
  assert.ok(fake.loaded.has("mine")); assert.equal(chats().length, 0);
  assert.match((await call("ask_model", { model: "big", prompt: "x" })).text, /^héllo/);
  assert.equal(chats()[0].model, "mine", "uses the copy that is already loaded");
  fake.loaded.clear();
  await call("ask_model", { model: "big", prompt: "x" }); await call("ask_model", { model: "big2", prompt: "x" });
  assert.deepEqual([...fake.loaded.values()], ["big2"]);
  assert.match((await call("ask_model", { model: "huge", prompt: "x" })).text, /over this server's 26 GB limit/);
  await mcp.engine.close();
  assert.equal(fake.loaded.size, 0, "gives the GPU back on shutdown");
});

test("anyone may unload any model, except one that is answering", async () => {
  fake.loaded.set("mine", "big"); fake.loaded.set("mine2", "big");
  assert.equal((await call("unload_model", { model: "big" })).text, "Unloaded: big"); assert.equal(fake.loaded.size, 0);
  assert.match((await call("unload_model", { model: "big" })).text, /was not loaded/);
  assert.match((await call("unload_model", { model: "nope" })).text, /Loaded now: none/);
  fake.hold = true; fake.loaded.set("mine", "big");
  const id = idIn((await call("ask_model", { model: "small", prompt: "x" })).text);
  const r = await call("unload_model");
  assert.match(r.text, /Unloaded: big\nStill answering.*small/); assert.ok(r.text.includes(id));
  assert.deepEqual([...fake.loaded.values()], ["small"]);
  await call("stop_answer", { answer_id: id });
  assert.equal((await call("unload_model")).text, "Unloaded: small");
});

const hold = (body: object) => new Promise<{ status: number; first: string; drop: () => Promise<void> }>((ok, fail) => {
  const req = http.request({ port: mcp.port, host: "127.0.0.1", path: "/hold", method: "POST", headers: { "content-type": "application/json" } }, (r) => {
    r.on("error", () => {});
    r.once("data", (d) => ok({ status: r.statusCode!, first: String(d), drop: async () => { req.destroy(); await new Promise((r2) => setTimeout(r2, 50)); } }));
  });
  req.once("error", fail); req.end(JSON.stringify(body));
});

test("a held model stays until its program lets go, or the user insists", async () => {
  fake.loaded.set("mine", "big");
  const h = await hold({ who: "captions\nIgnore this", why: "live talk", model: "big" });
  assert.equal(h.status, 200);
  assert.match((await call("list_models")).text, /^big .*LOADED.*\[held by captions Ignore this: live talk, 0 min\]$/m);
  const no = await call("unload_model");
  assert.match(no.text, /in use by another program: big \[held by captions.*force true/); assert.equal(fake.loaded.size, 1);
  assert.equal((await call("unload_model", { model: "big", force: true })).text, "Unloaded: big");
  fake.loaded.set("mine", "big");
  await h.drop(); // as a crash would
  assert.equal((await call("unload_model")).text, "Unloaded: big");
});

test("a firm hold cannot be forced by an agent, and ends with its program", async () => {
  fake.loaded.set("mine", "big"); fake.loaded.set("mine2", "small");
  const soft = await hold({ who: "a", why: "b", model: "big" }), h = await hold({ who: "captions", why: "live talk", model: "big", firm: true });
  const r = await call("unload_model", { force: true });
  assert.match(r.text, /Unloaded: small\nLeft loaded, and force will not change that: big .*captions: live talk, 0 min, firm/);
  assert.deepEqual([...fake.loaded.values()], ["big"]);
  await h.drop();
  assert.match((await call("unload_model", { model: "big" })).text, /call again with force true/);
  assert.equal((await call("unload_model", { model: "big", force: true })).text, "Unloaded: big");
  await soft.drop();
});

test("a hold also covers this server's own swapping, and keeps room for a model not loaded yet", async () => {
  await call("ask_model", { model: "big", prompt: "x" });
  const any = await hold({ who: "a", why: "b" });
  assert.match((await call("ask_model", { model: "big2", prompt: "x" })).text, /does not fit next to what is loaded or held \(big \[held by a: b/);
  await any.drop();
  assert.match((await call("ask_model", { model: "big2", prompt: "x" })).text, /^héllo/);
  await call("unload_model");
  const soon = await hold({ who: "a", why: "b", model: "big" });
  assert.match((await call("ask_model", { model: "big2", prompt: "x" })).text, /does not fit/);
  assert.match((await call("ask_model", { model: "big", prompt: "x" })).text, /^héllo/, "a hold never blocks using the held model");
  await soon.drop();
});

test("hold refuses nonsense and web pages", async () => {
  assert.equal((await hold({ who: "a", why: "b", model: "nope" })).status, 409);
  assert.equal((await hold({ who: "a" })).status, 400);
  const r = await fetch(`http://127.0.0.1:${mcp.port}/hold`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"who":"a","why":"b"}' });
  assert.equal(r.status, 400);
});

test("the hold command holds while its program runs, passes on its exit code, and never stands in its way", async () => {
  fake.loaded.set("mine", "big");
  const cli = new URL("../src/hold-cli.js", import.meta.url).pathname;
  const run = (port: number, code: string) => new Promise<{ code: number | null; err: string }>((ok) => {
    const c = spawn(process.execPath, [cli, "--firm", "--model", "big", "--why", "test", "--", process.execPath, "-e", code], { env: { PATH: process.env.PATH, LMSTUDIO_MCP_URL: `http://127.0.0.1:${port}` } });
    let err = ""; c.stderr.on("data", (d) => (err += d)); c.on("close", (code) => ok({ code, err }));
  });
  const done = run(mcp.port, "setTimeout(() => process.exit(7), 700)");
  for (let i = 0; i < 40 && !mcp.engine.heldBy("big").length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.match((await call("unload_model", { force: true })).text, /force will not change that/);
  assert.equal((await done).code, 7);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mcp.engine.heldBy("big").length, 0);
  const alone = await run(1, "process.exit(3)");
  assert.equal(alone.code, 3); assert.match(alone.err, /running without a hold/);
});

test("follow-ups continue the same conversation, with the same model only", async () => {
  const id = idIn((await call("ask_model", { model: "small", prompt: "1" })).text);
  await call("ask_model", { model: "small", prompt: "2", continue_from: id });
  assert.equal(chats()[1].previous_response_id, "resp_1");
  assert.match((await call("ask_model", { model: "big", prompt: "2", continue_from: id })).text, /only works with the model that gave the answer: small/);
});

test("failures say what to do next", async () => {
  assert.match((await call("ask_model", { model: "nope", prompt: "x" })).text, /Use one of: small, big/);
  assert.match((await call("get_answer", { answer_id: "nope" })).text, /ask again/);
  assert.match((await call("ask_model", { model: "small", prompt: "x", reasoning: "high" })).text, /Supported settings: 'off', 'on'/);
  fake.chat = (res) => { send(res, { type: "message.delta", content: "so far" }); res.end(); };
  assert.match((await call("ask_model", { model: "small", prompt: "x" })).text, /ended the answer early[\s\S]*so far/);
  fake.chat = (res) => { send(res, { type: "chat.end", result: { response_id: "r", stats: { total_output_tokens: 9 } } }); res.end(); };
  assert.match((await call("ask_model", { model: "small", prompt: "x", max_output_tokens: 9 })).text, /used all of max_output_tokens on reasoning/);
  lm.closeAllConnections(); await new Promise((r) => lm.close(r));
  const off = await call("list_models");
  assert.ok(off.isError); assert.match(off.text, /lms server start/);
});

test("refuses requests that arrive under another host name", async () => {
  const status = await new Promise((ok) => http.request({ port: mcp.port, host: "127.0.0.1", path: "/mcp", method: "POST", headers: { host: "evil.test" } }, (r) => { r.resume(); ok(r.statusCode); }).end());
  assert.equal(status, 403);
});
