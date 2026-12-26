import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config.js";
import { Store } from "../src/store.js";

const cfg = { dataDir: "data", publicUrl: "https://gw.example" };
test("configured OAuth lifetimes must be positive whole numbers of seconds", () => {
  for (const field of ["accessTokenTtlSec", "refreshTokenTtlSec"]) {
    for (const v of ["3600", 0, -1, 0.5, null, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => parseConfig({ ...cfg, [field]: v }), new RegExp(field));
    }
  }
  assert.equal(parseConfig({ ...cfg, accessTokenTtlSec: 60 }).accessTokenTtlSec, 60);
});

test("publicUrl is a canonical origin for discovery and resource URLs", () => {
  for (const suffix of ["/path", "?q", "#fragment"]) assert.throws(() => parseConfig({ ...cfg, publicUrl: cfg.publicUrl + suffix }), /publicUrl/);
});

test("sweep retires all records due at the current second and keeps later ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-expiry-"));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(Date, "now", () => 1000_000);
  for (const expiresAt of [1000, 1001]) {
    const key = String(expiresAt);
    const row = { clientId: "id", email: "owner", resource: "mcp:one", scopes: ["mcp"], expiresAt, codeChallenge: "a".repeat(43), redirectUri: "https://a.test/cb" };
    store.putPending({ ...row, id: key, nonce: key });
    store.putCode(key, row);
    for (const kind of ["access", "refresh", "spent", "static"] as const) store.putToken(kind + key, { ...row, kind });
  }
  assert.equal(store.peekCode("1000"), undefined);
  assert.equal(store.getToken("refresh1000", "refresh"), undefined);
  assert.equal(store.getToken("refresh1001", "refresh")?.clientId, "id");
  store.sweep();
  assert.deepEqual(store.staticTokens().map((r) => r.expiresAt), [1001]);
  for (const table of ["codes", "pending", "tokens"]) {
    assert.deepEqual(store.db.prepare(`SELECT DISTINCT expires FROM ${table}`).all().map((r) => r.expires), [1001]);
  }
});

test("a failed write rolls back consumption and partial issuance together", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-rollback-"));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const row = { clientId: "c", email: "owner", resource: "https://gw.example/one/mcp", scopes: ["mcp"], expiresAt: 9e9 };
  store.putToken("original", { ...row, kind: "refresh" });
  assert.throws(() => store.transaction(() => {
    store.spendRefresh("original", store.getToken("original", "refresh")!);
    store.putToken("partial", { ...row, kind: "access" });
    throw new Error("simulated write failure");
  }), /simulated write failure/);
  assert.equal(store.getToken("original", "refresh")?.clientId, "c");
  assert.equal(store.findToken("partial"), undefined);
});
