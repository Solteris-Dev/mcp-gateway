import { spawn } from "node:child_process";
import http from "node:http";
import { basename } from "node:path";

// hold [--model KEY] [--why TEXT] [--firm] -- command [args...]
// Runs the command and asks the LM Studio MCP to keep the model loaded meanwhile. The hold is a courtesy to the
// command, so nothing about it may stop or delay the command.
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const given = dd < 0 ? argv : argv.slice(0, dd), flags = given.filter((f) => f !== "--firm"), cmd = dd < 0 ? [] : argv.slice(dd + 1);
const opts: Record<string, string> = {};
let ok = cmd.length > 0 && flags.length % 2 === 0;
for (let i = 0; i < flags.length; i += 2) { if (flags[i] === "--model" || flags[i] === "--why") opts[flags[i].slice(2)] = flags[i + 1]; else ok = false; }
if (!ok) { console.error("usage: hold [--model KEY] [--why TEXT] [--firm] -- command [args...]"); process.exit(2); }

const url = new URL("/hold", process.env.LMSTUDIO_MCP_URL ?? "http://127.0.0.1:8096");
const who = basename(cmd[0]).slice(0, 60);
const body = JSON.stringify({ who, why: (opts.why ?? "running").slice(0, 160), ...(opts.model ? { model: opts.model } : {}), ...(given.length > flags.length ? { firm: true } : {}) });
let told = "";
const say = (m: string) => { if (m !== told) console.error(`hold: ${m}`); told = m; };
const connect = () => {
  let settled = false;
  const again = () => { if (!settled) { settled = true; setTimeout(connect, 5000).unref(); } };
  const req = http.request(url, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
    let text = "";
    res.on("data", (d) => { if (res.statusCode !== 200) text += d; });
    res.on("error", again);
    if (res.statusCode === 200) told = "";
    res.on("close", () => { if (res.statusCode !== 200) say(`running without a hold: ${text.slice(0, 500)}`); again(); });
  });
  req.on("error", (e) => { say(`running without a hold, will keep trying (${(e as NodeJS.ErrnoException).code ?? e.message})`); again(); });
  req.end(body);
};
connect();

const child = spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => child.kill(s));
child.on("error", (e) => { console.error(`hold: cannot run ${cmd[0]}: ${e.message}`); process.exit(127); });
child.on("exit", (code, signal) => process.exit(code ?? 128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15)));
