import type { AddressInfo } from "node:net";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AskError, Engine, type EngineOptions, type Job } from "./engine.js";

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError } : {}) });
const guard = async (f: () => Promise<string>) => {
  try { return text(await f()); }
  catch (e) { if (e instanceof AskError) return text(e.message, true); throw e; }
};

/** What the asking model reads. The answer comes first; bookkeeping is one line at the end. */
export function report(job: Job, ahead: number): string {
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

function buildServer(engine: Engine, waitMs: number): McpServer {
  const s = new McpServer({ name: "lmstudio", version: "0.1.0" }, {
    instructions: "Runs questions on the user's own GPU through LM Studio. The local models see only the prompt you send: no files, tools, or this conversation. They are smaller than you, so check what they return.",
  });
  s.registerTool("list_models", {
    title: "List local models", annotations: { readOnlyHint: true, openWorldHint: false },
    description: "List the models in the user's LM Studio: size, context, whether loaded, and allowed reasoning settings. Call it before the first ask_model, because the keys are specific to this machine.",
  }, () => guard(async () => (await engine.models()).map((m) =>
    `${m.key} | ${m.sizeGb.toFixed(1)} GB | context up to ${m.maxContext} | ${m.loadedContext ? `LOADED (context ${m.loadedContext})` : "not loaded"} | reasoning: ${m.reasoning.join("/") || "none"}`,
  ).join("\n") || "LM Studio has no language models downloaded."));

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
    },
  }, (a) => guard(async () => {
    const job = await engine.ask({ model: a.model, prompt: a.prompt, system: a.system, reasoning: a.reasoning, temperature: a.temperature, maxOutputTokens: a.max_output_tokens, continueFrom: a.continue_from });
    await engine.wait(job, waitMs);
    return report(job, engine.ahead(job));
  }));

  s.registerTool("get_answer", {
    title: "Get a local model's answer", annotations: { readOnlyHint: true, openWorldHint: false },
    description: `Wait up to about ${Math.round(waitMs / 1000)} s for an answer that ask_model did not return in time. Call again while it says not finished.`,
    inputSchema: { answer_id: z.string().max(64) },
  }, (a) => guard(async () => { const job = engine.get(a.answer_id); await engine.wait(job, waitMs); return report(job, engine.ahead(job)); }));

  s.registerTool("stop_answer", {
    title: "Stop a local model", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Stop a question that is waiting or running, freeing the GPU. Returns what was written so far.",
    inputSchema: { answer_id: z.string().max(64) },
  }, (a) => guard(async () => { const job = engine.stop(a.answer_id); return report(job, 0); }));

  s.registerTool("unload_model", {
    title: "Unload local models", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Free the user's GPU by unloading a model, or all of them, including ones the user loaded. Use it when the user asks, or to make room for a model they asked for. Nothing is deleted: a model loads again when next asked. Say which ones you unloaded.",
    inputSchema: { model: z.string().max(200).optional().describe("A key from list_models. Leave out to unload everything") },
  }, (a) => guard(async () => {
    const { unloaded, busy } = await engine.unload(a.model);
    return [unloaded.length ? `Unloaded: ${unloaded.join(", ")}` : busy.length ? "" : "Nothing to unload; it was not loaded.",
      busy.length ? `Still answering, so left loaded: ${busy.join(", ")}. Call stop_answer first if it should stop.` : ""].filter(Boolean).join("\n");
  }));
  return s;
}

/** Serve the tools as stateless streamable HTTP on loopback; put the gateway in front for anything else. */
export async function startLmStudio(opts: EngineOptions & { port: number; waitMs?: number }) {
  const engine = new Engine(opts);
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => { if (LOCAL_HOST.test(req.headers.host ?? "")) next(); else res.status(403).end(); }); // DNS-rebinding guard
  app.get("/healthz", (_req, res) => { res.json({ ok: true }); });
  app.post("/mcp", express.json({ limit: "4mb" }), async (req, res) => {
    const server = buildServer(engine, opts.waitMs ?? 45_000);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.status(405).set("allow", "POST").end(); });
  const http = app.listen(opts.port, "127.0.0.1");
  await new Promise<void>((ok, fail) => { http.once("listening", ok); http.once("error", fail); });
  return {
    port: (http.address() as AddressInfo).port, engine,
    close: async () => { http.closeAllConnections(); await Promise.all([new Promise((r) => http.close(r)), engine.close()]); },
  };
}
