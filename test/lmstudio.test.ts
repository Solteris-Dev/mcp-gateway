// The LM Studio tools against a fake LM Studio: no GPU, no real models.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/lmstudio/engine.js";
import { startLmStudio } from "../src/lmstudio/server.js";

interface Fake { unloading?: () => Promise<void>; failUnload?: boolean; loaded: Map<string, string>; calls: { path: string; body: Record<string, unknown> }[]; hold: boolean; chat: (res: http.ServerResponse, body: Record<string, unknown>) => void; dropped: number; running: number; peak: number }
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
    if (path === "models") return json({ models: [...Object.entries(SIZES).map(([key, size_bytes]) => ({ key, type: "llm", size_bytes, max_context_length: 8192, loaded_instances: [...fake.loaded].filter(([, k]) => k === key).map(([id]) => ({ id, config: { context_length: 8192 } })), capabilities: { reasoning: { allowed_options: ["off", "on"] } } })), { key: "eyes", type: "llm", size_bytes: 1e9, max_context_length: 99_999, capabilities: { vision: true } }, { key: "embedder", type: "embedding" }] });
    fake.calls.push({ path, body });
    if (path === "models/load") { fake.loaded.set(`i-${body.model}`, body.model); return json({ instance_id: `i-${body.model}` }); }
    if (path === "models/unload") await fake.unloading?.();
    if (path === "models/unload" && fake.failUnload) return json({ error: "busy" }, 503);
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
  assert.match(l.text, /^small \| 2\.0 GB \| not loaded, context 8192 when loaded \(model limit 8192\) \| reasoning: off\/on$/m); assert.ok(!l.text.includes("embedder"));
  assert.match(l.text, /^eyes \| .*context 16384 when loaded \(model limit 99999\) \| no reasoning setting, leave it out \| vision model, but only text can be sent$/m);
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
  assert.match(r.text, /Unloaded: big\nStill answering.*small/); assert.ok(!r.text.includes(id), "the id would open another app's conversation");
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

const question = { model: "small", prompt: "hi" };
const reservation = { who: "captions", why: "live", model: "small", firm: true };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("questions arriving together share the three slots, including validation", async () => {
  fake.hold = true;
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => mcp.engine.ask(question)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
  assert.match(String(results.find((r) => r.status === "rejected")?.reason), /already waiting/);
});

test("two named holds arriving for the last slot cannot both acquire it", async () => {
  const releases = await Promise.all(Array.from({ length: 49 }, () => mcp.engine.hold({ who: "a", why: "b" })));
  const results = await Promise.allSettled([mcp.engine.hold(reservation), mcp.engine.hold(reservation)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  releases.forEach((release) => release());
  await mcp.engine.hold(reservation);
});

test("stopping a queued question releases its controller without waiting for the first", async () => {
  fake.hold = true;
  const engine = mcp.engine;
  const first = await engine.ask(question);
  const second = await engine.ask(question);
  assert.equal(second.status, "queued");
  engine.stop(second.id);
  assert.equal(engine["aborts"].size, 1);
  engine.stop(first.id);
});

test("closing during validation admits no work after shutdown", async () => {
  const engine = mcp.engine;
  const attempts = Promise.allSettled([engine.ask(question), engine.hold(reservation)]);
  await engine.close();
  assert.deepEqual((await attempts).map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(engine.heldBy("small").length, 0);
  assert.equal(chats().length, 0);
});

test("finished answers expire without another question", async (t) => {
  const engine = new Engine({ url: `http://127.0.0.1:${(lm.address() as AddressInfo).port}`, keepMs: 30 });
  t.after(() => engine.close());
  const job = await engine.ask(question);
  await engine.wait(job, 2000);
  assert.equal(job.status, "done");
  await delay(80);
  assert.equal(engine["jobs"].size, 0);
  assert.throws(() => engine.get(job.id), /No answer/);
});

test("a failed swap keeps ownership for retry and skips the new load", async () => {
  const engine = mcp.engine;
  const big = await engine.ask({ ...question, model: "big" });
  await engine.wait(big, 2000);
  fake.failUnload = true;
  const next = await engine.ask({ ...question, model: "big2" });
  await engine.wait(next, 2000);
  fake.failUnload = false;
  await engine.close();
  assert.equal(next.status, "failed");
  assert.equal(fake.calls.filter((c) => c.path === "models/load").length, 1);
  assert.equal(fake.loaded.size, 0);
});

test("shutdown leaves a firm-held model loaded", async () => {
  const engine = mcp.engine;
  const j = await engine.ask(question);
  await engine.wait(j, 2000);
  await engine.hold(reservation);
  await engine.close();
  assert.equal(fake.loaded.get("i-small"), "small");
});

test("releasing a hold during a long answer does not queue an immediate idle unload", async (t) => {
  const engine = new Engine({ url: `http://127.0.0.1:${(lm.address() as AddressInfo).port}`, idleMs: 100 });
  t.after(() => engine.close());
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { fake.chat = (res) => { finish = () => answer(res, "ok"); resolve(); }; });
  const j = await engine.ask(question);
  await started;
  (await engine.hold(reservation))();
  await delay(150);
  finish();
  await engine.wait(j, 2000);
  await delay(30);
  assert.ok(fake.loaded.has("i-small"));
  await delay(150);
  assert.equal(fake.loaded.size, 0);
});

test("a new firm hold waits for an in-flight unload before confirming", async () => {
  fake.loaded.set("old", "small");
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    fake.unloading = () => new Promise<void>((done) => { release = done; resolve(); });
  });
  const unloading = mcp.engine.unload();
  await started;
  const held = mcp.engine.hold(reservation).then(() => fake.loaded.has("old"));
  await delay(40);
  release();
  await unloading;
  assert.equal(await held, false);
});

test("loopback health accepts same origin and refuses unrelated browser origins", async () => {
  const origin = `http://127.0.0.1:${mcp.port}`;
  const health = (value: string) => fetch(origin + "/healthz", { headers: { origin: value } });
  assert.equal((await health(origin)).status, 200);
  assert.equal((await health("https://example.org")).status, 403);
});

test("MCP POST negotiates JSON before parsing", async () => {
  const r = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, { method: "POST", headers: { "content-type": "text/plain" } });
  assert.equal(r.status, 415);
});

test("server shutdown respects an open HTTP hold through cleanup", async () => {
  const j = await mcp.engine.ask(question);
  await mcp.engine.wait(j, 2000);
  const h = await hold(reservation);
  assert.equal(h.status, 200);
  await mcp.close();
  assert.equal(fake.loaded.get("i-small"), "small");
});

test("a stopped question never needs to retain the original prompt for retrieval", async () => {
  fake.hold = true;
  const job = await mcp.engine.ask(question);
  mcp.engine.stop(job.id);
  assert.equal(mcp.engine.get(job.id).ask.prompt, "");
  assert.equal(question.prompt, "hi");
});

test("saved answers stay on the computer: found, read in parts, handed to a model, kept or swept", async () => {
  const tools = async () => (await client.listTools()).tools;
  assert.equal((await tools()).length, 5, "nothing about saving unless a folder is set");
  assert.ok(!("save_as" in (await tools()).find((t) => t.name === "ask_model")!.inputSchema.properties!));
  const dir = mkdtempSync(join(tmpdir(), "lm-saved-")), url = `http://127.0.0.1:${(lm.address() as AddressInfo).port}`, logs: string[] = [];
  const restart = async () => {
    await client.close(); await mcp.close();
    mcp = await startLmStudio({ port: 0, url, waitMs: 300, saveDir: dir, log: (l) => logs.push(l) });
    client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcp.port}/mcp`)));
  };
  const names = (d = dir) => readdirSync(d).filter((n) => n.endsWith(".md")).sort();
  try {
    writeFileSync(join(dir, "diary.md"), "private Whiskers"); utimesSync(join(dir, "diary.md"), 1, 1);
    await restart();
    const long = "word ".repeat(20) + "x".repeat(3_899) + "\u{1F63A} Whiskers (the cat) " + "y".repeat(100);
    fake.chat = (res) => { send(res, { type: "message.delta", content: long }); answer(res, ""); };
    const ask = (extra = {}) => call("ask_model", { model: "small", prompt: "p", save_as: "../Cat Story!", ...extra });
    const r = await ask();
    const [file] = names().filter((n) => n !== "diary.md");
    assert.match(file, /^\d{4}-\d\d-\d\d-\d{4}-cat-story-small\.md$/); assert.ok(r.text.includes(file));
    assert.ok(r.text.length < 800 && !r.text.includes("Whiskers"));
    assert.equal(readFileSync(join(dir, file), "utf8"), long); assert.equal(statSync(join(dir, file)).mode & 0o077, 0);
    assert.ok(!(await call("get_answer", { answer_id: idIn(r.text) })).text.includes("Whiskers"));
    await ask(); assert.equal(names().length, 3, "the same title in the same minute replaces nothing");
    await restart(); // files outlive the server, for any app

    const list = (await call("find_answers")).text;
    assert.equal(list.split("\n").length, 2); assert.ok(!/diary|private|Whiskers/.test(list)); assert.match(list, /deleted after \d{4}-/);
    const hit = (await call("find_answers", { search: "whiskers (THE", file })).text;
    const at = Number(/at (\d+): /.exec(hit)![1]);
    assert.equal(long.slice(at, at + 8), "Whiskers"); assert.ok(hit.length < 500); assert.match(hit, /\n\n1 found\./);
    assert.match((await call("find_answers", { search: "private" })).text, /in none of the 2/);

    const first = (await call("read_answer", { file })).text, from = Number(/from (\d+)\./.exec(first)![1]);
    assert.equal(from, 3999, "a part does not end inside a character");
    const rest = (await call("read_answer", { file, from })).text;
    assert.equal(first.split("\n\n---\n")[0] + rest.split("\n\n---\n")[0], long); assert.match(rest, /That is the end/);
    assert.match((await call("read_answer", { file, from, length: 1 })).text, /^\u{1F63A}\n/u);
    for (const bad of ["diary.md", "../../etc/passwd", "kept", "."]) for (const t of ["read_answer", "keep_answer", "find_answers"]) assert.equal((await call(t, { file: bad })).isError, true, `${t} ${bad}`);

    fake.chat = (res) => answer(res, "short");
    await call("ask_model", { model: "small", prompt: "Summarize", files: [file] });
    assert.equal(chats().at(-1)!.input, `Summarize\n\n--- File: ${file} ---\n${long}\n--- End of ${file} ---`);
    assert.equal((await call("ask_model", { model: "small", prompt: "x", files: ["diary.md"] })).isError, true);

    assert.match((await call("keep_answer", { file })).text, /^Kept: /); assert.match((await call("keep_answer", { file })).text, /already kept/);
    assert.match((await call("find_answers", { file })).text, /\| kept \|/);
    const other = names().find((n) => n !== "diary.md")!, old = Date.now() / 1000 - 31 * 86_400;
    for (const p of [join(dir, other), join(dir, "kept", file)]) utimesSync(p, old, old);
    await restart();
    assert.deepEqual(names(), ["diary.md"]); assert.deepEqual(names(join(dir, "kept")), [file]);
    assert.ok(logs.some((l) => l.includes(`deleted ${other}`)));

    // Stopped half way: what there is gets saved. No folder any more: the text is not lost.
    fake.hold = true;
    const half = idIn((await ask()).text);
    assert.match((await call("stop_answer", { answer_id: half })).text, /^Stopped\.[\s\S]*Saved on the user's computer/);
    fake.hold = false; rmSync(dir, { recursive: true });
    assert.match((await ask()).text, /^\[The file could not be written[^\n]*\n\nshort/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("list_models says what the queue is doing, without naming anyone's question", async () => {
  assert.match((await call("list_models")).text, /\n\nNo question is running; 0 waiting\. .* 26 GB in all\./);
  fake.hold = true;
  const a = idIn((await call("ask_model", { model: "small", prompt: "PRIVATE" })).text), b = idIn((await call("ask_model", { model: "big", prompt: "PRIVATE" })).text);
  const l = (await call("list_models")).text;
  assert.match(l, /\n\nAnswering with small, \d+ s so far; 1 waiting\./);
  for (const x of [a, b, "PRIVATE"]) assert.ok(!l.includes(x));
  for (const t of (await client.listTools()).tools) assert.equal(t.annotations?.destructiveHint, false, t.name);
});
