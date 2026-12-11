import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloneInto } from "../src/lib/github.js";

const base = () => fs.mkdtempSync(path.join(os.tmpdir(), "1mind-clone-"));
const dies = (dir) => async () => {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  throw new Error("cancelled");
};

test("a clone that dies part-way leaves nothing for the next pull to trip on", async () => {
  const dir = path.join(base(), "repo");
  await assert.rejects(cloneInto(dir, dies(dir)), /cancelled/);
  assert.equal(fs.existsSync(dir), false);
});

test("a folder that was already there is never removed", async () => {
  const dir = base();
  fs.writeFileSync(path.join(dir, "keep.txt"), "x");
  await assert.rejects(cloneInto(dir, dies(dir)), /cancelled/);
  assert.equal(fs.existsSync(path.join(dir, "keep.txt")), true);
});

test("a successful clone stays", async () => {
  const dir = path.join(base(), "repo");
  await cloneInto(dir, async () => fs.mkdirSync(dir));
  assert.equal(fs.existsSync(dir), true);
});
