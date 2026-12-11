import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accessToken } from "../src/config.js";

test("accessToken never returns an empty signing secret", (t) => {
  const had = process.env.ONEMIND_TOKEN;
  delete process.env.ONEMIND_TOKEN;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-token-"));
  t.after(() => {
    if (had !== undefined) process.env.ONEMIND_TOKEN = had;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "token");

  for (const blank of ["", "\n"]) {
    fs.writeFileSync(file, blank);
    const made = accessToken(file);
    assert.ok(made.length >= 32);
    assert.equal(accessToken(file), made, "the replacement is saved");
  }
});
