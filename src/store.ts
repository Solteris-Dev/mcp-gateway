import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { chmodSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const MAX_UNAPPROVED = 200, MAX_PENDING = 5000, MAX_PENDING_PER_SOURCE = 20;
const now = () => Math.floor(Date.now() / 1000);

export interface Pending { id: string; clientId: string; redirectUri: string; codeChallenge: string; state?: string; scopes: string[]; resource: string; nonce: string; expiresAt: number; email?: string; awaitingApproval?: boolean; browser?: string; tries?: number; source?: string }
export interface Code { clientId: string; redirectUri: string; codeChallenge: string; scopes: string[]; resource: string; email: string; expiresAt: number; credId?: string }
export interface TokenRow { kind: "access" | "refresh" | "static" | "spent"; clientId: string; scopes: string[]; resource: string; email: string; expiresAt: number; credId?: string; grantId?: string; spentAt?: number }

export class Store {
  db: DatabaseSync;
  private key: Buffer;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "gateway.db"));
    chmodSync(join(dir, "gateway.db"), 0o600);
    const keyPath = join(dir, "secret.key");
    if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    this.key = readFileSync(keyPath);
    this.db.exec("PRAGMA busy_timeout = 3000"); // the token command writes to the same file while the gateway runs
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approved_clients (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, json TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (id TEXT PRIMARY KEY, blob TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, json TEXT NOT NULL, expires INTEGER NOT NULL);
    `);
    this.db.exec("INSERT OR IGNORE INTO approved_clients SELECT DISTINCT client_id FROM tokens WHERE kind != 'static'"); // sign-ins from before this table
  }
  sweep() {
    const t = now();
    for (const tbl of ["pending", "codes", "tokens"]) this.db.prepare(`DELETE FROM ${tbl} WHERE expires <= ?`).run(t);
    // Anyone may register a client; one that nobody approved within a day is only clutter.
    this.db.prepare("DELETE FROM clients WHERE created < ? AND id NOT IN (SELECT id FROM approved_clients)").run(t - 86_400);
    // credentials nobody's tokens refer to any more (grace period covers the gap between the form and the token exchange)
    this.db.prepare("DELETE FROM secrets WHERE created < ? AND NOT EXISTS (SELECT 1 FROM tokens WHERE json_extract(tokens.json,'$.credId') = secrets.id) AND NOT EXISTS (SELECT 1 FROM codes WHERE json_extract(codes.json,'$.credId') = secrets.id)").run(t - 900);
  }
  /** AES-256-GCM with the key file in the data directory. */
  seal(plain: string): string {
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
  }
  open(blob: string): string {
    const b = Buffer.from(blob, "base64"), d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
  }
  putSecret(id: string, plain: string) { this.db.prepare("INSERT INTO secrets VALUES (?,?,?)").run(id, this.seal(plain), now()); }
  getSecret(id: string): string | undefined {
    const r = this.db.prepare("SELECT blob FROM secrets WHERE id=?").get(id) as { blob: string } | undefined;
    try { return r ? this.open(r.blob) : undefined; } catch { return undefined; }
  }
  /** Disconnect: remove the credentials and every token that could use them. */
  revokeCred(credId: string) {
    this.db.prepare("DELETE FROM tokens WHERE json_extract(json,'$.credId') = ?").run(credId);
    this.db.prepare("DELETE FROM secrets WHERE id=?").run(credId);
  }
  findToken(token: string): TokenRow | undefined {
    const r = this.db.prepare("SELECT json FROM tokens WHERE hash=?").get(sha256(token)) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  getClient(id: string) { const r = this.db.prepare("SELECT json FROM clients WHERE id=?").get(id) as { json: string } | undefined; return r ? JSON.parse(r.json) : undefined; }
  /** Registration is open to anyone, so only the newest unapproved clients are kept. */
  putClient(id: string, c: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO clients VALUES (?,?,?)").run(id, JSON.stringify(c), now());
    this.db.prepare("DELETE FROM clients WHERE id NOT IN (SELECT id FROM approved_clients) AND rowid NOT IN (SELECT rowid FROM clients WHERE id NOT IN (SELECT id FROM approved_clients) ORDER BY rowid DESC LIMIT ?)").run(MAX_UNAPPROVED);
  }
  approveClient(id: string) { this.db.prepare("INSERT OR IGNORE INTO approved_clients VALUES (?)").run(id); }
  getSetting(name: string): string | undefined { return (this.db.prepare("SELECT value FROM settings WHERE name=?").get(name) as { value: string } | undefined)?.value; }
  putSetting(name: string, value: string) { this.db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(name, value); }
  /** Device tokens, newest last. Only their hashes are stored, so they are listed by label. */
  staticTokens(): TokenRow[] { return (this.db.prepare("SELECT json FROM tokens WHERE kind='static' AND expires>? ORDER BY rowid").all(now()) as { json: string }[]).map((r) => JSON.parse(r.json)); }
  deleteStatic(clientId: string): number { return Number(this.db.prepare("DELETE FROM tokens WHERE kind='static' AND client_id=?").run(clientId).changes); }
  /** Anyone may start a sign-in. The cap per source keeps one address from pushing out the owner's open page. */
  putPending(p: Pending) {
    this.db.prepare("INSERT INTO pending VALUES (?,?,?)").run(p.id, JSON.stringify(p), p.expiresAt);
    if (p.source !== undefined) this.db.prepare("DELETE FROM pending WHERE json_extract(json,'$.source') = ?1 AND rowid NOT IN (SELECT rowid FROM pending WHERE json_extract(json,'$.source') = ?1 ORDER BY rowid DESC LIMIT ?2)").run(p.source, MAX_PENDING_PER_SOURCE);
    this.db.prepare("DELETE FROM pending WHERE rowid NOT IN (SELECT rowid FROM pending ORDER BY rowid DESC LIMIT ?)").run(MAX_PENDING);
  }
  takePending(id: string): Pending | undefined {
    const r = this.db.prepare("SELECT json FROM pending WHERE id=? AND expires>?").get(id, now()) as { json: string } | undefined;
    this.db.prepare("DELETE FROM pending WHERE id=?").run(id);
    return r ? JSON.parse(r.json) : undefined;
  }
  putCode(code: string, c: Code) { this.db.prepare("INSERT INTO codes VALUES (?,?,?)").run(sha256(code), JSON.stringify(c), c.expiresAt); }
  peekCode(code: string): Code | undefined {
    const r = this.db.prepare("SELECT json FROM codes WHERE hash=? AND expires>?").get(sha256(code), now()) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  takeCode(code: string): Code | undefined { const c = this.peekCode(code); this.db.prepare("DELETE FROM codes WHERE hash=?").run(sha256(code)); return c; }
  putToken(token: string, t: TokenRow) { this.db.prepare("INSERT INTO tokens VALUES (?,?,?,?,?)").run(sha256(token), t.kind, t.clientId, JSON.stringify(t), t.expiresAt); }
  getToken(token: string, kind: TokenRow["kind"]): TokenRow | undefined {
    const r = this.db.prepare("SELECT json FROM tokens WHERE hash=? AND kind=? AND expires>?").get(sha256(token), kind, now()) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  /** Older rows have no grant id. Keep their original client and resource grouping. */
  revokeGrant(t: TokenRow) {
    this.db.prepare("DELETE FROM tokens WHERE client_id=? AND json_extract(json,'$.resource')=? AND json_extract(json,'$.grantId') IS ?").run(t.clientId, t.resource, t.grantId ?? null);
    if (t.credId) this.revokeCred(t.credId);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  /** A used refresh token is remembered until it would have expired, so a second use can be recognised. */
  spendRefresh(token: string, t: TokenRow) { this.db.prepare("UPDATE tokens SET kind='spent', json=? WHERE hash=?").run(JSON.stringify({ ...t, kind: "spent", spentAt: now() }), sha256(token)); }
  deleteToken(token: string) { this.db.prepare("DELETE FROM tokens WHERE hash=?").run(sha256(token)); }
  /** An upstream was removed: end every sign-in that could reach it, and delete the credentials stored for them. */
  revokeResource(resource: string) {
    const creds = this.db.prepare("SELECT DISTINCT json_extract(json,'$.credId') AS c FROM tokens WHERE json_extract(json,'$.resource') = ? AND json_extract(json,'$.credId') IS NOT NULL").all(resource) as { c: string }[];
    this.db.prepare("DELETE FROM tokens WHERE json_extract(json,'$.resource') = ?").run(resource);
    this.db.prepare("DELETE FROM codes WHERE json_extract(json,'$.resource') = ?").run(resource);
    this.db.prepare("DELETE FROM pending WHERE json_extract(json,'$.resource') = ?").run(resource);
    for (const { c } of creds) this.db.prepare("DELETE FROM secrets WHERE id=?").run(c);
  }
  /** Drop everything bound to an MCP that is not in this list, so a name that is used again starts with no tokens. */
  keepResources(resources: string[]): string[] {
    const keep = new Set(resources);
    const bound = this.db.prepare("SELECT json_extract(json,'$.resource') AS r FROM tokens UNION SELECT json_extract(json,'$.resource') FROM codes UNION SELECT json_extract(json,'$.resource') FROM pending").all() as { r: string | null }[];
    const gone = bound.flatMap(({ r }) => (r === null || keep.has(r) ? [] : [r]));
    for (const r of gone) this.revokeResource(r);
    return gone;
  }
  /** Apps signed in with OAuth: one row per app, MCP and account. `expiresAt` is when it ends if the app stops refreshing. */
  signIns(): { clientId: string; name: string; resource: string; email: string; expiresAt: number }[] {
    return this.db.prepare(`
      SELECT t.client_id AS clientId, coalesce(json_extract(c.json,'$.client_name'), '') AS name, json_extract(t.json,'$.resource') AS resource, json_extract(t.json,'$.email') AS email, max(t.expires) AS expiresAt
      FROM tokens t LEFT JOIN clients c ON c.id = t.client_id
      WHERE t.kind IN ('access','refresh') AND t.expires > ? GROUP BY 1, 3, 4 ORDER BY min(t.rowid)`).all(now()) as never;
  }
  /** End every sign-in of one app, finished or under way. Its registration stays: that alone opens nothing, and the app can ask again. */
  revokeClient(clientId: string): number {
    return this.transaction(() => {
      const creds = this.db.prepare("SELECT json_extract(json,'$.credId') AS c FROM tokens WHERE client_id=?1 AND kind != 'static' UNION SELECT json_extract(json,'$.credId') FROM codes WHERE json_extract(json,'$.clientId')=?1").all(clientId) as { c: string | null }[];
      let n = Number(this.db.prepare("DELETE FROM tokens WHERE client_id=? AND kind != 'static'").run(clientId).changes);
      for (const t of ["codes", "pending"]) n += Number(this.db.prepare(`DELETE FROM ${t} WHERE json_extract(json,'$.clientId')=?`).run(clientId).changes);
      for (const { c } of creds) if (c) this.db.prepare("DELETE FROM secrets WHERE id=?").run(c);
      return n;
    });
  }
  close() { this.db.close(); }
}
