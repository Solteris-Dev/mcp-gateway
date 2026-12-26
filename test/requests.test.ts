import { test } from "node:test";
import assert from "node:assert/strict";
import { minuteLimit, oauthStore } from "../src/requests.js";

test("a full minute recovers on schedule and leaves other callers independent", (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const full = minuteLimit(2, 3);
  assert.equal(full("first"), false);
  now += 1000;
  assert.equal(full("first"), false);
  now += 1000;
  assert.equal(full("first"), true);
  assert.equal(full("second"), false);
  now = 60_000;
  assert.equal(full("first"), false);
  assert.equal(full("first"), true);
});

test("OAuth counters honor the SDK window and retain only the most recent sources", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const store = oauthStore(2);
  store.init({ windowMs: 1000 });
  assert.equal(store.increment("one").totalHits, 1);
  assert.equal(store.increment("two").totalHits, 1);
  assert.equal(store.increment("two").totalHits, 2);
  assert.equal(store.increment("three").totalHits, 1);
  assert.equal(store.increment("two").totalHits, 3);
  assert.equal(store.increment("one").totalHits, 1);
  now = 1000;
  assert.equal(store.increment("two").totalHits, 1);
});
