// The @conjure client must fail fast and cleanly when the Conjure server is down or hangs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createConjure, createConjureRoutes } from "../src/conjure-forecast/conjure.mjs";

const post = (text) => new Request("http://127.0.0.1/api/predict", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });

// A fetch that never answers until its signal aborts, like a server that accepted the socket and went quiet.
const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
  init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
});

test("a Conjure server that never answers gives a 504, not a request that hangs forever", async () => {
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch: hangingFetch, requestTimeoutMs: 50 });
  const routes = createConjureRoutes({ conjure, secret: "s", prefix: "/api/predict" });
  const started = Date.now();
  const res = await routes(post("@conjure will it ship?"), { user: "cid_owner" });
  assert.equal(res.status, 504);
  assert.match((await res.json()).error, /too long/);
  assert.ok(Date.now() - started < 5000);
});

test("an unreachable Conjure server gives a 502 with a clear message, not a thrown TypeError", async () => {
  const fetch = async () => { throw new TypeError("fetch failed"); };
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch });
  const routes = createConjureRoutes({ conjure, secret: "s", prefix: "/api/predict" });
  const res = await routes(post("@conjure will it ship?"), { user: "cid_owner" });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "Couldn't reach Conjure.");
});

test("a caller's own cancel is passed through, not reported as a Conjure failure", async () => {
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch: hangingFetch });
  const ac = new AbortController();
  const p = conjure.get("abc", ac.signal);
  ac.abort(new Error("stop"));
  await assert.rejects(p, /stop/);
});

test("wait() does not pile up abort listeners on the caller's signal while polling", async () => {
  let n = 0;
  const fetch = async () => new Response(JSON.stringify({ id: "p1", status: ++n >= 15 ? "done" : "running", round: n }));
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch, pollMs: 1 });
  const ac = new AbortController();
  let live = 0;
  const add = ac.signal.addEventListener.bind(ac.signal);
  const remove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = (type, fn, o) => { if (type === "abort") live++; return add(type, fn, o); };
  ac.signal.removeEventListener = (type, fn, o) => { if (type === "abort") live--; return remove(type, fn, o); };
  const done = await conjure.wait("p1", { signal: ac.signal });
  assert.equal(done.status, "done");
  assert.ok(live <= 1, `abort listeners left on the signal: ${live}`);
});
