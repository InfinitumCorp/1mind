import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { validRepo, repoDir, localState } from "../src/lib/github.js";
import { EXCLUDED } from "../src/lib/products.js";
import { intEnv, REPOS_DIR } from "../src/config.js";

test("validRepo accepts normal names and rejects traversal/odd input", () => {
  for (const ok of ["1mind", "my-repo_2.x", "A".repeat(100)]) assert.equal(validRepo(ok), ok !== undefined);
  for (const bad of [".", "..", "", "a/b", "a b", "a\b", "x".repeat(101), null, undefined, 5, "../etc"]) {
    assert.equal(validRepo(bad), false, String(bad));
  }
});

test("validRepo rejects excluded (military) repos", () => {
  for (const name of EXCLUDED) assert.equal(validRepo(name), false, name);
});

test("repoDir stays inside the workspace and throws on invalid names", () => {
  assert.equal(repoDir("1mind"), path.join(REPOS_DIR, "1mind"));
  assert.throws(() => repoDir("../x"), /invalid repo name/);
  assert.throws(() => repoDir(".."), /invalid repo name/);
});

test("localState reports pulled flag and branch from HEAD", () => {
  const name = "zz-localstate-test";
  const dir = path.join(REPOS_DIR, name);
  try {
    assert.deepEqual(localState(name), { pulled: false });
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/dev\n");
    assert.deepEqual(localState(name), { pulled: true, branch: "dev", path: dir });
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "0123456789abcdef\n");
    assert.equal(localState(name).branch, "0123456");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("intEnv parses, defaults, and validates", () => {
  const k = "ZZ_INTENV_TEST";
  try {
    delete process.env[k];
    assert.equal(intEnv(k, 1), undefined);
    process.env[k] = "  ";
    assert.equal(intEnv(k, 1), undefined);
    process.env[k] = "5";
    assert.equal(intEnv(k, 1), 5);
    process.env[k] = "0";
    assert.equal(intEnv(k, 0), 0);
    for (const bad of ["0", "-1", "1.5", "abc"]) {
      process.env[k] = bad;
      assert.throws(() => intEnv(k, 1), /must be an integer >= 1/, bad);
    }
  } finally {
    delete process.env[k];
  }
});
