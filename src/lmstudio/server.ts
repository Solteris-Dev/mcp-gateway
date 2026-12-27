import { jsonErrors, jsonRequest, localRequest } from "../requests.js";
import type { AddressInfo } from "node:net";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AskError, describeHolds, Engine, type EngineOptions, type Job } from "./engine.js";
import { findSaved, readPart, receipt } from "./saved.js";

const line = (max: number) => z.string().min(1).max(max).transform((s) => s.replace(/[\p{Cc}\s]+/gu, " ").trim());
const HOLD = z.object({ who: line(60), why: line(160), model: z.string().max(200).optional(), firm: z.boolean().optional() }).strict();
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError } : {}) });
const guard = async (f: () => Promise<string>) => {
  try { return text(await f()); }
  catch (e) { if (e instanceof AskError) return text(e.message, true); throw e; }
};

/** What the asking model reads. The answer comes first; bookkeeping is one line at the end. */
export function report(job: Job, ahead: number, read = false, from = 0): string {
  // Copies: what a caller sees in place of the text, or one part of it.
  if (job.saved) job = { ...job, saved: undefined, save: false, text: read ? readPart(job.saved, from) : receipt(job.saved) };
  else if (job.save && job.endedAt && job.text && !read) job = { ...job, text: `The file could not be written, so there is none. The text (${job.text.length} characters) is kept here for 2 hours: call get_answer with read true. Tell the user.` };
  const secs = Math.round(((job.endedAt ?? Date.now()) - (job.startedAt ?? job.createdAt)) / 1000);
  if (job.status === "done") {
    const cap = !job.hitCap ? "" : job.text
      ? "\n\n[Cut off at max_output_tokens. Ask again with a higher limit, or with continue_from and \"go on\".]"
      : "[No answer: it used all of max_output_tokens on reasoning. Ask again with a higher limit or reasoning \"off\".]";
    const speed = job.stats?.tokens_per_second ? `, ${Math.round(job.stats.tokens_per_second)} tokens/s` : "";
    return `${job.text}${cap}\n\n---\n${job.ask.model}, ${secs} s${speed}. answer_id: ${job.id}`;
  }
  if (job.status === "failed" || job.status === "stopped") return `${job.status === "failed" ? `Failed: ${job.error}` : "Stopped."}${job.text ? `\n\nWritten so far:\n${job.text}` : ""}`;
  const state = job.status === "queued" ? `waiting, ${ahead} ahead of it` : job.status === "loading" ? "loading the model"
    : job.text ? `writing, ${job.text.length} characters so far` : job.reasoningChars ? `reasoning, ${job.reasoningChars} characters so far` : "reading the prompt";
  return `Not finished yet (${state}, ${secs} s). Call get_answer with answer_id "${job.id}" to wait for it.`;
}

const SAVE = { save: z.boolean().optional().describe("Write the answer to a file on the user's computer and return only its name, size and first words, so the text does not fill this conversation. Use it when the user wants a file, or for a long answer you do not need to read") };
const READ = {
  read: z.boolean().optional().describe("For a saved answer: return its text. Without this you get only the file's name and size"),
  from: z.number().int().min(0).optional().describe("With read: the character to start at. Long texts come in parts, and each part says where the next one starts"),
};

function buildServer(engine: Engine, waitMs: number): McpServer {
  const canSave = engine.saveDir !== undefined;
  const s = new McpServer({ name: "lmstudio", version: "0.1.0" }, {
    instructions: "Runs questions on the user's own GPU through LM Studio. The local models see only the prompt you send: no files, tools, or this conversation. They are smaller than you, so check what they return.",
  });
  s.registerTool("list_models", {
    title: "List local models", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: "List the models in the user's LM Studio: size, whether loaded, context in tokens (prompt and answer must fit in it together), and allowed reasoning settings, then whether a question is running or waiting. Call it before the first ask_model, because the keys are specific to this machine.",
  }, () => guard(async () => {
    const models = await engine.models();
    if (!models.length) return "LM Studio has no language models downloaded.";
    return models.map((m) =>
      `${m.key} | ${m.sizeGb.toFixed(1)} GB | ${m.loadedContext ? `LOADED, context ${m.loadedContext}` : `not loaded, context ${m.loadContext} when loaded`} (model limit ${m.maxContext}) | ${m.reasoning.length ? `reasoning: ${m.reasoning.join("/")}` : "no reasoning setting, leave it out"}${m.vision ? " | vision model, but only text can be sent" : ""}${m.loadedContext ? describeHolds(engine.heldBy(m.key)) : ""}`,
    ).join("\n") + `\n\n${engine.status()}`;
  }));

  s.registerTool("ask_model", {
    title: "Ask a local model", annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    description: `Send a prompt to one of the user's local models. Returns the answer, or after about ${Math.round(waitMs / 1000)} s an answer_id to pass to get_answer, since loading a large model alone can take a while. Questions run one at a time. A loaded model answers soonest.`,
    inputSchema: {
      model: z.string().max(200).describe("A key from list_models"),
      prompt: z.string().min(1).max(400_000).describe("Everything the model needs; it cannot see this conversation"),
      system: z.string().max(50_000).optional().describe("System prompt"),
      reasoning: z.enum(["off", "low", "medium", "high", "on"]).optional().describe("One of the settings list_models shows for this model. \"off\" is much faster"),
      temperature: z.number().min(0).max(2).optional(),
      max_output_tokens: z.number().int().min(1).max(100_000).optional().describe("Includes reasoning, so leave room for it"),
      continue_from: z.string().max(64).optional().describe("An earlier answer_id, to follow up with the same model in the same conversation"),
      ...(canSave ? SAVE : ({} as typeof SAVE)),
    },
  }, (a) => guard(async () => {
    const job = await engine.ask({ model: a.model, prompt: a.prompt, system: a.system, reasoning: a.reasoning, temperature: a.temperature, maxOutputTokens: a.max_output_tokens, continueFrom: a.continue_from, save: a.save });
    await engine.wait(job, waitMs);
    return report(job, engine.ahead(job));
  }));

  s.registerTool("get_answer", {
    title: "Get a local model's answer", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: `Wait up to about ${Math.round(waitMs / 1000)} s for an answer that ask_model did not return in time. Call again while it says not finished.${canSave ? " Saved answers can be fetched at any later time." : ""}`,
    inputSchema: { answer_id: z.string().max(64), ...(canSave ? READ : ({} as typeof READ)) },
  }, (a) => guard(async () => {
    let job: Job;
    try { job = engine.get(a.answer_id); }
    catch (e) { // forgotten by now, but perhaps still on disk
      const saved = engine.saveDir && findSaved(engine.saveDir, a.answer_id);
      if (!saved) throw e;
      return a.read ? readPart(saved, a.from ?? 0) : receipt(saved);
    }
    await engine.wait(job, waitMs);
    return report(job, engine.ahead(job), a.read, a.from);
  }));

  s.registerTool("stop_answer", {
    title: "Stop a local model", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Stop a question that is waiting or running, freeing the GPU. Returns what was written so far.",
    inputSchema: { answer_id: z.string().max(64) },
  }, (a) => guard(async () => { const job = engine.stop(a.answer_id); return report(job, 0); }));

  s.registerTool("unload_model", {
    title: "Unload local models", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Free the user's GPU by unloading a model, or all of them, including ones the user loaded. Use it when the user asks, or to make room for a model they asked for. Nothing is deleted: a model loads again when next asked. Say which ones you unloaded. A program on this computer may be holding a model; then this says who and why instead, so tell the user.",
    inputSchema: { model: z.string().max(200).optional().describe("A key from list_models. Leave out to unload everything"), force: z.boolean().optional().describe("Unload even if a program holds it. Only after the user has heard who holds it and still wants it gone. Firm holds ignore it") },
  }, (a) => guard(async () => {
    const { unloaded, busy, held, firm } = await engine.unload(a.model, a.force);
    return [unloaded.length ? `Unloaded: ${unloaded.join(", ")}` : busy.length + held.length + firm.length ? "" : "Nothing to unload; it was not loaded.",
      busy.length ? `Still answering, so left loaded: ${busy.join(", ")}. To stop it first, call stop_answer with the answer_id you were given for it. If you were given none, another app asked: tell the user.` : "",
      held.length ? `Left loaded, in use by another program: ${held.join(", ")}. If the user still wants it unloaded, call again with force true.` : "",
      firm.length ? `Left loaded, and force will not change that: ${firm.join(", ")}. The program asked not to be interrupted by agents. Tell the user; they can close that program or unload the model in LM Studio.` : ""].filter(Boolean).join("\n");
  }));
  return s;
}

/** Serve the tools as stateless streamable HTTP on loopback; put the gateway in front for anything else. */
export async function startLmStudio(opts: EngineOptions & { port: number; waitMs?: number }) {
  const engine = new Engine(opts);
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => { if (localRequest(req.headers)) next(); else res.status(403).end(); }); // DNS-rebinding guard
  app.get("/healthz", (_req, res) => { res.json({ ok: true }); });
  // A hold lasts as long as its connection, so a program that crashes lets go by itself. JSON only: a web page cannot
  // send that here without asking first, and it is never told yes.
  app.post("/hold", express.json({ limit: "4kb" }), async (req, res) => {
    const p = HOLD.safeParse(req.body);
    if (!p.success) { res.status(400).json({ error: 'send JSON: {"who":"my-program","why":"live captions","model":"a key from LM Studio; leave out for whatever is loaded","firm":false}' }); return; }
    let release: () => void;
    try { release = await engine.hold(p.data); }
    catch (e) { res.status(e instanceof AskError ? 409 : 500).json({ error: e instanceof AskError ? e.message : "internal error" }); return; }
    if (res.destroyed) { release(); return; }
    res.writeHead(200, { "content-type": "application/x-ndjson" }).write('{"held":true}\n');
    const beat = setInterval(() => res.write("\n"), 30_000); // some HTTP clients give up on a silent connection
    res.on("close", () => { clearInterval(beat); release(); });
  });
  // Only programs on this computer reach this: the gateway passes on /mcp and nothing else.
  app.post("/stop", (req, res) => {
    if (!jsonRequest(req.headers)) { res.status(415).end(); return; }
    res.json({ stopped: engine.stopAll() });
  });
  app.post("/mcp", (req, res, next) => {
    if (!jsonRequest(req.headers)) { res.status(415).end(); return; }
    next();
  }, express.json({ limit: "4mb" }), async (req, res) => {
    const server = buildServer(engine, opts.waitMs ?? 45_000);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.status(405).set("allow", "POST").end(); });
  app.use(jsonErrors);
  const http = app.listen(opts.port, "127.0.0.1");
  await new Promise<void>((ok, fail) => { http.once("listening", ok); http.once("error", fail); });
  return {
    port: (http.address() as AddressInfo).port, engine,
    close: async () => {
      const closed = new Promise((r) => http.close(r));
      const cleanup = engine.close(); // freeze active holds before disconnecting their owners
      http.closeAllConnections();
      await Promise.all([closed, cleanup]);
    },
  };
}
