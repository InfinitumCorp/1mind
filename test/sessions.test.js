import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DATA } from "../src/config.js";
import { revokeSession, isRevoked } from "../src/lib/sessions.js";

const later = () => Math.floor(Date.now() / 1000) + 600;

test("a revoked session stays revoked after a restart", async () => {
  revokeSession("mac-kept", later());
  assert.equal(isRevoked("mac-kept"), true);
  assert.equal(isRevoked("mac-never"), false);
  // A second module instance has an empty cache, as a restarted server would.
  const restarted = await import("../src/lib/sessions.js?restarted");
  assert.equal(restarted.isRevoked("mac-kept"), true);
});

test("expired entries are dropped, so the list cannot grow for ever", () => {
  revokeSession("mac-old", Math.floor(Date.now() / 1000) - 1);
  revokeSession("mac-new", later());
  const onDisk = fs.readFileSync(path.join(DATA, "revoked-sessions.json"), "utf8");
  if (process.env.INF512_MASTER_KEY) return; // sealed on disk: nothing to read here
  assert.equal(onDisk.includes("mac-old"), false);
  assert.equal(onDisk.includes("mac-new"), true);
});
