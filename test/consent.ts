import assert from "node:assert/strict";

// A browser approves the client, visits fake Google and returns with the state cookie.
export async function googleSignIn(a: URL): Promise<Response> {
  const page = await fetch(a, { redirect: "manual" });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(a.searchParams.get("redirect_uri")!));
  assert.ok(html.includes(a.searchParams.get("resource")!));
  assert.match(html, /Claude/);
  const id = /name="id" value="([^"]+)"/.exec(html)![1];
  const start = await fetch(new URL("/approve", a), {
    method: "POST", headers: { origin: a.origin }, body: new URLSearchParams({ id, decision: "approve" }), redirect: "manual",
  });
  assert.equal(start.status, 302);
  const cookie = start.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/i);
  const back = await fetch(start.headers.get("location")!, { redirect: "manual" });
  return fetch(back.headers.get("location")!, { headers: { cookie: cookie.split(";")[0] }, redirect: "manual" });
}
