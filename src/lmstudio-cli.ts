import { startLmStudio } from "./lmstudio/server.js";

// Settings come from the environment, so the API token never shows in a command line.
const num = (name: string, fallback: number) => {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
};
const s = await startLmStudio({
  port: num("PORT", 8096), url: process.env.LMSTUDIO_URL || undefined, apiKey: process.env.LMSTUDIO_API_KEY || undefined,
  maxLoadedGb: num("LMSTUDIO_MAX_GB", 26), contextLength: num("LMSTUDIO_CONTEXT", 16_384), idleMs: num("LMSTUDIO_IDLE_MINUTES", 10) * 60_000,
  saveDir: process.env.LMSTUDIO_SAVE_DIR || undefined, saveDays: process.env.LMSTUDIO_SAVE_DAYS === "0" ? 0 : num("LMSTUDIO_SAVE_DAYS", 30),
  log: (l) => console.error(l),
});
console.log(`lmstudio MCP on 127.0.0.1:${s.port}`);
let stopping = false;
const stop = () => { if (stopping) return; stopping = true; s.close().finally(() => process.exit(0)); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
