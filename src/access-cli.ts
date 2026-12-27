import { loadConfig } from "./config.js";
import { newDeviceToken, newOwnerKey } from "./owner.js";
import { Registry } from "./registry.js";
import { Store } from "./store.js";

/** An app picks its own name, so keep it to one plain line. */
const plain = (s: string) => s.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 60) || "(no name)";
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

const USAGE = `usage (GATEWAY_CONFIG names the config file):
  access owner-key                                make a new owner key (replaces the old one)
  access token add <label> <mcp> [--days 90]      make a token for one device or app, for one MCP
  access token list
  access token revoke <label>                     end every token with that label, at once
  access app list                                 apps signed in with OAuth
  access app revoke <id>                          end every sign-in of that app, at once`;

const args = process.argv.slice(2);
const cfg = loadConfig(process.env.GATEWAY_CONFIG ?? new URL("../../config.json", import.meta.url).pathname);
const store = new Store(cfg.dataDir);
const [a, b, label, mcp] = args;
try {
  if (a === "owner-key" && args.length === 1) {
    console.log(newOwnerKey(store));
    console.error("Save it in your password manager: it is shown only once. Apps you already approved stay signed in; 'access app list' shows them.");
  } else if (a === "token" && b === "add" && label && mcp) {
    const names = new Registry(cfg.upstreams, { dir: cfg.upstreamsDir, tailnet: cfg.tailnet }).names();
    if (!names.includes(mcp)) throw new Error(`no MCP named '${mcp}'; the gateway has: ${names.join(", ") || "none"}`);
    const i = args.indexOf("--days");
    if (args.length !== 4 && !(i === 4 && args.length === 6)) throw new Error(USAGE);
    console.log(newDeviceToken(store, label, mcp, i < 0 ? 90 : Number(args[5])));
    console.error(`Shown only once. Address: ${cfg.publicUrl}/${mcp}/mcp   Header: Authorization: Bearer <token>`);
  } else if (a === "token" && b === "list" && args.length === 2) {
    for (const t of store.staticTokens()) console.log(`${t.clientId.slice(7)}\t${t.resource.slice(4)}\texpires ${day(t.expiresAt)}`);
  } else if (a === "token" && b === "revoke" && label && args.length === 3) {
    const n = store.deleteStatic(`device:${label}`);
    if (!n) throw new Error(`no token labelled '${label}'`);
    console.log(`revoked ${n}`);
  } else if (a === "app" && b === "list" && args.length === 2) {
    for (const s of store.signIns()) console.log(`${s.clientId}\t${plain(s.name)}\t${/\/([^/]+)\/mcp$/.exec(s.resource)?.[1] ?? s.resource}\t${s.email}\tends ${day(s.expiresAt)} unless the app renews it`);
  } else if (a === "app" && b === "revoke" && label && args.length === 3) {
    if (!store.revokeClient(label)) throw new Error(`no app with the id '${label}'; see: access app list`);
    console.log("revoked. The app can only come back through the approval page.");
  } else throw new Error(USAGE);
} catch (e) { console.error((e as Error).message); process.exitCode = 1; }
finally { store.close(); }
