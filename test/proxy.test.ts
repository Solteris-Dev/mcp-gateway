// What the proxy does with hostile requests and odd upstreams.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { canonical, upstreamRouter } from "../src/proxy.js";

let gw: http.Server, up: http.Server, other: http.Server, base: string, live = true, stolen = 0, lifetime = 60;
const seen: string[] = [];
const listen = async (s: http.Server) => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };

before(async () => {
  other = http.createServer((_q, r) => { stolen++; r.end("{}"); });
  const elsewhere = await listen(other);
  up = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      seen.push(b);
      if (b.includes("go-away")) return void res.writeHead(307, { location: elsewhere }).end();
      if (b.includes("stream")) return void res.writeHead(200, { "content-type": "text/event-stream" }).write(": hi\n\n");
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const app = express();
  app.use(upstreamRouter({
    name: "x", upstream: { url: await listen(up), headers: { "x-key": "SECRET" }, tools: { deny: ["delete"] } }, resource: "http://gw.test/x/mcp", metadataUrl: "http://gw.test/m", publicAuthServer: "http://gw.test",
    verifier: { verifyAccessToken: async (token) => { if (!live) throw new InvalidTokenError("revoked"); return { token, clientId: "c", scopes: [], expiresAt: Date.now() / 1000 + lifetime, resource: new URL("http://gw.test/x/mcp") }; } },
    getCredentials: () => undefined, audit: () => {}, recheckMs: 50,
  }));
  gw = http.createServer(app); base = await listen(gw);
});
after(() => { for (const s of [gw, up, other]) { s.closeAllConnections(); s.close(); } });
const post = (body: string) => fetch(`${base}/x/mcp`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body });

test("a repeated key cannot show the policy one tool and the upstream another", async () => {
  await post('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete","name":"read","arguments":{"id":12345678901234567890}}}');
  assert.equal(seen.at(-1), '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","arguments":{"id":12345678901234567890}}}');
  const n = seen.length;
  assert.match(await (await post('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","name":"delete"}}')).text(), /not available/);
  for (const name of ['["delete"]', "{}", "null", "1"]) assert.equal((await post(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":${name}}}`)).status, 400);
  for (const b of ["null", "[null]", "1"]) assert.equal((await post(b)).status, 400);
  assert.equal(seen.length, n);
  assert.equal(canonical('{"params":{"a":1.10,"b":"é","__proto__":{"c":1e400}}}'), '{"params":{"a":1.10,"b":"é","__proto__":{"c":1e400}}}');
});

test("an upstream's redirect is refused, so its key goes nowhere else", async () => {
  assert.equal((await post('{"id":1,"method":"go-away"}')).status, 502);
  assert.equal(stolen, 0);
});

test("revoking a token ends a stream that is already open", async () => {
  const r = await post('{"id":1,"method":"stream"}');
  assert.equal(r.status, 200);
  setTimeout(() => { live = false; }, 120);
  const t = Date.now();
  await assert.rejects(r.text());
  assert.ok(Date.now() - t >= 100 && Date.now() - t < 3000);
  live = true;
});

test("an open stream closes on the verifier's expiry deadline", async () => {
  lifetime = 0.25;
  try {
    const r = await post('{"id":1,"method":"stream"}');
    assert.equal(r.status, 200);
    const result = await Promise.race([
      r.text().then(() => "ended", () => "closed"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 1200)),
    ]);
    assert.equal(result, "closed");
  } finally { lifetime = 60; }
});
