import { randomBytes } from "node:crypto";
import { prepareDir, saveAnswer, type Saved } from "./saved.js";

/**
 * Questions for the local models behind LM Studio's REST API (v1, LM Studio 0.4.0 or newer).
 * One question runs at a time, because the models share one GPU. A question outlives the request that asked it, so
 * a caller whose tool calls time out (web and phone apps) can come back for the answer.
 */
export interface EngineOptions {
  /** LM Studio's address. Loopback by default. */
  url?: string;
  /** An LM Studio API token, needed only when its server requires one. */
  apiKey?: string;
  /** Refuse to load a model when the files of all loaded models would exceed this many GB. */
  maxLoadedGb?: number;
  /** Context length for models this server loads. */
  contextLength?: number;
  /** Unload a model this server loaded after this long without a question. */
  idleMs?: number;
  /** Stop an answer that takes longer than this. */
  maxRunMs?: number;
  /** Forget finished answers after this long. */
  keepMs?: number;
  maxWaiting?: number;
  /** Folder for answers a caller asks to have saved. Without it, saving is not offered at all. */
  saveDir?: string;
  log?: (line: string) => void;
}

export interface Ask { model: string; prompt: string; system?: string; reasoning?: string; temperature?: number; maxOutputTokens?: number; continueFrom?: string; save?: boolean }
export type Status = "queued" | "loading" | "running" | "done" | "failed" | "stopped";
export interface Job {
  id: string; ask: Ask; status: Status; text: string; reasoningChars: number; createdAt: number; startedAt?: number; endedAt?: number;
  error?: string; responseId?: string; stats?: { total_output_tokens?: number; reasoning_output_tokens?: number; tokens_per_second?: number }; hitCap?: boolean;
  /** Asked to be saved. `saved` is set once it is; if writing failed, the text is still here until the job is forgotten. */
  save?: boolean; saved?: Saved;
}
export interface Model { key: string; name: string; sizeGb: number; maxContext: number; /** What this server would load it with. */ loadContext: number; loadedContext?: number; vision: boolean; reasoning: string[] }

interface RawModel {
  key: string; type: string; display_name?: string; size_bytes?: number; max_context_length?: number;
  loaded_instances?: { id: string; config?: { context_length?: number } }[];
  capabilities?: { vision?: boolean; reasoning?: { allowed_options?: string[] } };
}

/** A local program's request to leave a model loaded. A firm one cannot be overridden by an agent. Without a model it covers whatever is loaded. */
export interface Hold { who: string; why: string; model?: string; firm?: boolean; since: number }

/** An error whose message is meant for the asking model: it says what to do next. */
export class AskError extends Error {}

const GB = 1e9;
export const describeHolds = (hs: Hold[]) => (hs.length ? ` [held by ${hs.map((h) => `${h.who}: ${h.why}, ${Math.round((Date.now() - h.since) / 60_000)} min${h.firm ? ", firm" : ""}`).join("; ")}]` : "");
const ended = (j: Job) => j.status === "done" || j.status === "failed" || j.status === "stopped";

export class Engine {
  private jobs = new Map<string, Job>();
  private aborts = new Map<string, { ac: AbortController; previous?: string }>();
  private waiters = new Map<string, Set<() => void>>();
  private own = new Set<string>();
  private holds = new Set<Hold>();
  private shutdown = new AbortController();
  private checking = 0;
  private checkingHolds = 0;
  private changes: Promise<void> = Promise.resolve();
  private worker?: Promise<void>;
  private expiry = new Map<string, NodeJS.Timeout>();
  private idleTimer?: NodeJS.Timeout;
  private o: Required<Omit<EngineOptions, "apiKey" | "saveDir">> & { apiKey?: string };
  readonly saveDir?: string;

  constructor(opts: EngineOptions = {}) {
    if (opts.saveDir) this.saveDir = prepareDir(opts.saveDir);
    this.o = {
      maxLoadedGb: 26, contextLength: 16_384, idleMs: 10 * 60_000, maxRunMs: 30 * 60_000,
      keepMs: 2 * 3_600_000, maxWaiting: 8, log: () => {}, ...opts, url: (opts.url ?? "http://127.0.0.1:1234").replace(/\/+$/, ""),
    };
  }

  private async api(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    let r: Response;
    try {
      r = await fetch(`${this.o.url}/api/v1/${path}`, {
        method: body === undefined ? "GET" : "POST", signal: signal ?? AbortSignal.timeout(15_000),
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new AskError("LM Studio is not answering. Its local server is probably off: ask the user to start it (Developer tab, or `lms server start`), then try again.");
    }
    if (r.ok) return r;
    const j = (await r.json().catch(() => undefined)) as { error?: { message?: string } | string } | undefined;
    const why = typeof j?.error === "string" ? j.error : j?.error?.message;
    if (r.status === 401 || r.status === 403) throw new AskError("LM Studio refused this server's API token. Only the user can fix that: LMSTUDIO_API_KEY must hold a token from LM Studio's Server Settings.");
    throw new AskError(`LM Studio refused: ${why ?? `HTTP ${r.status}`}`);
  }

  private async raw(signal?: AbortSignal): Promise<RawModel[]> {
    return ((await (await this.api("models", undefined, signal)).json()) as { models: RawModel[] }).models.filter((m) => m.type === "llm");
  }

  async models(): Promise<Model[]> {
    return (await this.raw()).map((m) => ({
      key: m.key, name: m.display_name ?? m.key, sizeGb: (m.size_bytes ?? 0) / GB, maxContext: m.max_context_length ?? 0, loadContext: this.contextFor(m),
      loadedContext: m.loaded_instances?.[0]?.config?.context_length, vision: m.capabilities?.vision ?? false,
      reasoning: m.capabilities?.reasoning?.allowed_options ?? [],
    }));
  }

  // Model inventory changes and hold acquisition must agree on a single ordering.
  // Keep the (potentially very long) chat outside this critical section.
  private change<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.changes.then(() => { this.shutdown.signal.throwIfAborted(); return fn(); });
    this.changes = result.then(() => {}, () => {});
    return result;
  }

  /** Ask that a model stay loaded until the returned function is called. A model not loaded yet gets its room kept free. */
  async hold(h: Omit<Hold, "since">): Promise<() => void> {
    if (this.holds.size + this.checkingHolds >= 50) throw new AskError("50 holds are already open; something is not closing its connections.");
    this.checkingHolds++;
    try {
      return await this.change(async () => {
        if (h.model !== undefined) {
          const known = await this.raw();
          this.shutdown.signal.throwIfAborted();
          if (!known.some((m) => m.key === h.model)) throw new AskError(`No model '${h.model}' here. Use one of: ${known.map((m) => m.key).join(", ")}`);
        }
        const hold = { ...h, since: Date.now() };
        this.holds.add(hold);
        return () => { if (!this.shutdown.signal.aborted && this.holds.delete(hold)) this.startIdleTimer(); };
      });
    } finally { this.checkingHolds--; }
  }

  heldBy(key: string): Hold[] { return [...this.holds].filter((h) => h.model === undefined || h.model === key); }

  /** Put a question in the queue. Throws an AskError when it could never run, so the caller hears at once. */
  async ask(ask: Ask): Promise<Job> {
    this.shutdown.signal.throwIfAborted();
    let previous: string | undefined;
    if (ask.continueFrom) {
      const prev = this.jobs.get(ask.continueFrom);
      if (!prev) throw new AskError("continue_from names an answer this server no longer has (they are kept for 2 hours). Ask again without it and put the needed context in the prompt.");
      previous = prev.responseId;
      if (prev.status !== "done" || !previous) throw new AskError(`continue_from needs a finished answer; that one is ${prev.status}.`);
      if (prev.ask.model !== ask.model) throw new AskError(`continue_from only works with the model that gave the answer: ${prev.ask.model}.`);
    }
    if (this.aborts.size + this.checking >= this.o.maxWaiting) throw new AskError(`${this.o.maxWaiting} questions are already waiting. Collect or stop one before asking more.`);
    this.checking++;
    let known: RawModel[];
    try { known = await this.raw(AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000)])); }
    finally { this.checking--; }
    this.shutdown.signal.throwIfAborted();
    if (!known.some((m) => m.key === ask.model)) throw new AskError(`No model '${ask.model}' here. Use one of: ${known.map((m) => m.key).join(", ")}`);
    const job: Job = { id: randomBytes(12).toString("base64url"), ask, save: Boolean(ask.save && this.saveDir), status: "queued", text: "", reasoningChars: 0, createdAt: Date.now() };
    const ac = new AbortController();
    this.jobs.set(job.id, job);
    this.aborts.set(job.id, { ac, previous });
    if (!this.worker) this.worker = this.drain();
    return job;
  }

  get(id: string): Job {
    const j = this.jobs.get(id);
    if (!j) throw new AskError("No answer with that id. Answers are kept for 2 hours and are lost when this server restarts; ask again.");
    return j;
  }

  private contextFor(m: RawModel) { return Math.min(this.o.contextLength, m.max_context_length ?? this.o.contextLength); }

  /** What the queue is doing. No ids or prompts: the questions may be another app's. */
  status(): string {
    const open = [...this.jobs.values()].filter((j) => !ended(j)), now = open.find((j) => j.status !== "queued");
    const waiting = open.length - (now ? 1 : 0);
    const state = now ? `${now.status === "loading" ? "Loading" : "Answering with"} ${now.ask.model}, ${Math.round((Date.now() - now.startedAt!) / 1000)} s so far` : "No question is running";
    return `${state}; ${waiting} waiting. Asking a model loads it, up to ${this.o.maxLoadedGb} GB in all. Models loaded that way are swapped out for the next one without unload_model; those the user loaded or a program holds are not.`;
  }

  /** How many questions are ahead of this one. */
  ahead(job: Job): number {
    let n = 0;
    for (const j of this.jobs.values()) { if (j === job) break; if (!ended(j)) n++; }
    return n;
  }

  /** Resolve when the question has ended or the time is up, whichever comes first. */
  async wait(job: Job, ms: number): Promise<void> {
    if (ended(job) || ms <= 0) return;
    const set = this.waiters.get(job.id) ?? new Set();
    this.waiters.set(job.id, set);
    await new Promise<void>((ok) => {
      const finish = () => { clearTimeout(timer); set.delete(finish); ok(); };
      const timer = setTimeout(finish, ms);
      set.add(finish);
    });
  }

  stop(id: string): Job {
    const j = this.get(id);
    if (!ended(j)) { this.aborts.get(id)?.ac.abort(); this.end(j, "stopped"); }
    return j;
  }

  /** End every question, waiting or running. For the owner: a revoked token's questions would otherwise still take their turn. */
  stopAll(): number {
    const ids = [...this.aborts.keys()];
    for (const id of ids) this.stop(id);
    return ids.length;
  }

  private end(job: Job, status: Status, error?: string) {
    if (ended(job)) return;
    job.status = status; job.error = error; job.endedAt = Date.now();
    if (job.save && job.text) {
      try { job.saved = saveAnswer(this.saveDir!, job.id, job.ask.model, job.text); }
      catch (e) { this.o.log(`lmstudio: could not save an answer: ${(e as Error).message}`); }
    }
    for (const w of [...(this.waiters.get(job.id) ?? [])]) w();
    this.waiters.delete(job.id);
    this.aborts.delete(job.id);
    job.ask = { model: job.ask.model, prompt: "" };
    this.expiry.set(job.id, setTimeout(() => {
      this.jobs.delete(job.id);
      this.expiry.delete(job.id);
    }, this.o.keepMs).unref());
  }

  private async drain(): Promise<void> {
    while (this.aborts.size) {
      const [id, { ac, previous }] = this.aborts.entries().next().value!;
      await this.run(this.jobs.get(id)!, ac, previous);
    }
    this.worker = undefined;
    this.startIdleTimer();
  }

  private async run(job: Job, ac: AbortController, previous?: string): Promise<void> {
    if (ended(job)) return;
    clearTimeout(this.idleTimer);
    const limit = setTimeout(() => {
      this.end(job, "failed", `Stopped after ${Math.round(this.o.maxRunMs / 60_000)} minutes, the longest an answer may take. What it wrote so far is included.`);
      ac.abort();
    }, this.o.maxRunMs);
    job.startedAt = Date.now();
    try {
      job.status = "loading";
      const instance = await this.change(() => this.ensureLoaded(job.ask.model, ac.signal));
      if (ended(job)) return;
      job.status = "running";
      await this.stream(job, instance, ac.signal, previous);
      if (job.responseId) this.end(job, "done");
      else this.end(job, "failed", "LM Studio ended the answer early without saying why. The prompt may be longer than the model's loaded context.");
    } catch (e) {
      if (!ac.signal.aborted && !(e instanceof AskError)) this.o.log(`lmstudio: ${(e as Error).message}`);
      this.end(job, "failed", e instanceof AskError ? e.message : "The connection to LM Studio broke during the answer. Try again.");
    } finally {
      clearTimeout(limit);
    }
  }

  private startIdleTimer() {
    clearTimeout(this.idleTimer);
    if (this.worker || this.shutdown.signal.aborted || !this.own.size) return;
    this.idleTimer = setTimeout(() => {
      this.change(async () => { if (!this.worker) await this.unloadOwn(); }).catch((e) => {
        this.o.log(`lmstudio: ${(e as Error).message}`);
        this.startIdleTimer();
      });
    }, this.o.idleMs);
    this.idleTimer.unref();
  }

  /** Use the model if it is loaded; otherwise make room by unloading only what this server loaded itself. */
  private async ensureLoaded(key: string, signal: AbortSignal): Promise<string> {
    const models = await this.raw(signal);
    const target = models.find((m) => m.key === key);
    if (!target) throw new AskError(`Model '${key}' is no longer in LM Studio.`);
    const ready = target.loaded_instances?.[0];
    if (ready) return ready.id;
    const kept = models.flatMap((m) => {
      if (m === target) return [];
      const stay = (m.loaded_instances ?? []).filter((i) => !this.own.has(i.id) || this.heldBy(m.key).length);
      return stay.length ? stay.map(() => m) : [...this.holds].some((h) => h.model === m.key) ? [m] : [];
    });
    const total = (kept.reduce((n, m) => n + (m.size_bytes ?? 0), 0) + (target.size_bytes ?? 0)) / GB;
    if (total > this.o.maxLoadedGb) {
      throw new AskError(kept.length
        ? `'${key}' does not fit next to what is loaded or held (${kept.map((m) => m.key + describeHolds(this.heldBy(m.key))).join(", ")}), which is never unloaded automatically. Ask one of those instead, or free the GPU with unload_model and ask again.`
        : `'${key}' (${total.toFixed(1)} GB) is over this server's ${this.o.maxLoadedGb} GB limit. Pick a smaller model.`);
    }
    await this.unloadOwn(models);
    signal.throwIfAborted();
    const context_length = this.contextFor(target);
    // Not cancelled by a stop: LM Studio would finish loading anyway, and the model must be remembered to be unloaded.
    const r = (await (await this.api("models/load", { model: key, context_length }, AbortSignal.timeout(5 * 60_000))).json()) as { instance_id: string };
    this.own.add(r.instance_id);
    return r.instance_id;
  }

  /**
   * `force` overrides ordinary holds, for when the user said so. Nothing here overrides a firm one: only a program on
   * this computer can place it, and the user can still close that program or unload in LM Studio itself.
   * Unload one model, or every model, whoever loaded it. Open to every caller on purpose: loading it again is cheap.
   * Only a model that is answering one of this server's questions is left alone.
   */
  async unload(key?: string, force = false): Promise<{ unloaded: string[]; busy: string[]; held: string[]; firm: string[] }> {
    return this.change(() => this.unloadModels(key, force));
  }

  private async unloadModels(key: string | undefined, force: boolean) {
    const models = await this.raw();
    if (key !== undefined && !models.some((m) => m.key === key)) throw new AskError(`No model '${key}' here. Loaded now: ${models.filter((m) => m.loaded_instances?.length).map((m) => m.key).join(", ") || "none"}`);
    const active = [...this.jobs.values()].find((j) => j.status === "loading" || j.status === "running");
    const unloaded: string[] = [], busy: string[] = [], held: string[] = [], firm: string[] = [];
    for (const m of models) {
      if (!m.loaded_instances?.length || (key !== undefined && m.key !== key)) continue;
      if (active?.ask.model === m.key) { busy.push(m.key); continue; }
      const holds = this.heldBy(m.key);
      if (holds.some((h) => h.firm)) { firm.push(m.key + describeHolds(holds)); continue; }
      if (holds.length && !force) { held.push(m.key + describeHolds(holds)); continue; }
      for (const i of m.loaded_instances) { await this.unloadInstance(i.id); this.own.delete(i.id); }
      unloaded.push(m.key);
    }
    return { unloaded, busy, held, firm };
  }

  private async unloadInstance(id: string) {
    const r = await this.api("models/unload", { instance_id: id });
    await r.body?.cancel();
  }

  private async unloadOwn(models?: RawModel[]): Promise<void> {
    if (!this.own.size) return;
    const keyOf = new Map<string, string>();
    for (const m of models ?? await this.raw()) for (const i of m.loaded_instances ?? []) keyOf.set(i.id, m.key);
    for (const id of [...this.own]) {
      const key = keyOf.get(id);
      if (key && this.heldBy(key).length) continue;
      if (key) await this.unloadInstance(id);
      this.own.delete(id);
    }
  }

  private async stream(job: Job, instance: string, signal: AbortSignal, previous?: string): Promise<void> {
    const a = job.ask;
    // No `integrations`: a question from outside must not reach the MCP servers set up inside LM Studio.
    const r = await this.api("chat", {
      model: instance, input: a.prompt, stream: true, store: true,
      ...(a.system ? { system_prompt: a.system } : {}), ...(a.reasoning ? { reasoning: a.reasoning } : {}),
      ...(a.temperature === undefined ? {} : { temperature: a.temperature }), ...(a.maxOutputTokens ? { max_output_tokens: a.maxOutputTokens } : {}),
      ...(previous ? { previous_response_id: previous } : {}),
    }, signal);
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) if (line.startsWith("data:")) this.event(job, JSON.parse(line.slice(5)));
    }
  }

  private event(job: Job, e: { type: string; content?: string; error?: { message?: string }; result?: { response_id?: string; stats?: Job["stats"] } }) {
    if (ended(job)) return;
    if (e.type === "message.delta") job.text += e.content ?? "";
    else if (e.type === "reasoning.delta") job.reasoningChars += e.content?.length ?? 0;
    else if (e.type === "error") throw new AskError(`LM Studio reported: ${e.error?.message ?? "an unknown error"}`);
    else if (e.type === "chat.end") {
      job.responseId = e.result?.response_id;
      job.stats = e.result?.stats;
      job.hitCap = Boolean(job.ask.maxOutputTokens && (job.stats?.total_output_tokens ?? 0) >= job.ask.maxOutputTokens);
    }
  }

  /** Stop everything and give the GPU back. */
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    return this.closing = this.cleanup();
  }

  private closing?: Promise<void>;
  private async cleanup() {
    this.shutdown.abort();
    clearTimeout(this.idleTimer);
    for (const j of this.jobs.values()) if (!ended(j)) this.stop(j.id);
    await Promise.all([this.worker, this.changes]);
    for (const timer of this.expiry.values()) clearTimeout(timer);
    this.expiry.clear();
    this.jobs.clear();
    await this.unloadOwn().catch((e) => this.o.log(`lmstudio: ${(e as Error).message}`));
    this.holds.clear();
    this.own.clear();
  }
}
