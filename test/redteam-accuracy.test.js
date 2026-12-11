// A scan that could not check something must not invent findings or erase earlier ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { repoDir, apiAll } from "../src/lib/github.js";
import { scanPosture, scanDeps, getFindings, triage, unanswered, auditReport, records } from "../src/lib/redteam.js";

const repo = { name: "acc-repo", private: true, archived: false, defaultBranch: "main" };
const github = (answers) => {
  const api = async (route) => answers[route.includes("/protection") ? "protection" : route.includes("/rules/") ? "rules" : route.includes("secret-scanning") ? "secrets" : "code"];
  return { owner: async () => "o", listRepos: async () => [repo], api, apiAll: api };
};
const log = () => {};
const mine = () => getFindings().filter((f) => f.target === repo.name);
const alert = { rule: { description: "SQL injection", security_severity_level: "high" }, most_recent_instance: { location: { path: "a.js" } } };

test("unanswered: outages and rate limits are not answers, 403/404 are", () => {
  for (const error of ["gh timed out after 30s", "connect: connection refused", "gh: Server Error (HTTP 502)", "gh: API rate limit exceeded for user (HTTP 403)"]) assert.equal(unanswered({ error }), true, error);
  for (const error of ["gh: Branch not protected (HTTP 404)", "gh: Secret scanning is disabled on this repository. (HTTP 404)", "gh: Upgrade to GitHub Pro (HTTP 403)"]) assert.equal(unanswered({ error }), false, error);
  assert.equal(unanswered([]), false);
});

test("a posture scan during an outage keeps earlier findings and their triage", async () => {
  const off = { error: "gh: Not Found (HTTP 404)" };
  await scanPosture({ log }, github({ protection: { error: "gh: Branch not protected (HTTP 404)" }, rules: [], secrets: off, code: [alert, alert] }));
  assert.equal(mine().length, 3);
  assert.equal(new Set(mine().map((f) => f.id)).size, 3, "identical alerts need distinct ids");
  const target = mine().find((f) => f.title.startsWith("Code scanning"));
  triage(target.id, "accepted");

  const down = { error: "gh timed out after 30s" };
  await scanPosture({ log }, github({ protection: down, rules: down, secrets: down, code: down }));
  assert.equal(mine().length, 3);
  assert.equal(mine().find((f) => f.id === target.id).status, "accepted");
});

test("a posture scan with real answers still replaces findings", async () => {
  await scanPosture({ log }, github({ protection: {}, secrets: [], code: [] }));
  assert.equal(mine().length, 0);
});

test("a branch protected only by a ruleset is not reported unprotected", async () => {
  const none = { error: "gh: Branch not protected (HTTP 404)" };
  const unprotected = () => mine().filter((f) => /unprotected/.test(f.title)).length;
  await scanPosture({ log }, github({ protection: none, rules: [{ type: "deletion" }], secrets: [], code: [] }));
  assert.equal(unprotected(), 1, "blocking deletion alone still allows force pushes");
  // The ruleset lookup being down says nothing either way: the earlier finding stays.
  await scanPosture({ log }, github({ protection: none, rules: { error: "gh: Server Error (HTTP 502)" }, secrets: [], code: [] }));
  assert.equal(unprotected(), 1);
  await scanPosture({ log }, github({ protection: none, rules: [{ type: "non_fast_forward" }], secrets: [], code: [] }));
  assert.equal(unprotected(), 0);
});

test("alert lists are read to the last page, and a failed read is not a short list", async () => {
  let asked;
  const pages = await apiAll("repos/o/r/dependabot/alerts?per_page=100", async (args) => ((asked = args), [[1, 2], [3]]));
  assert.deepEqual(pages, [1, 2, 3]);
  assert.ok(asked.includes("--paginate") && asked.includes("--slurp"));
  const down = { error: "gh: Server Error (HTTP 502)" };
  assert.equal(await apiAll("repos/o/r/code-scanning/alerts", async () => down), down);
});

test("a failed package audit throws instead of reading as clean", () => {
  assert.throws(() => auditReport("npm", ""), /earlier findings kept/);
  assert.throws(() => auditReport("npm", '{"error":{"code":"ENOTFOUND","summary":"registry unreachable"}}'), /registry unreachable/);
  assert.deepEqual(auditReport("npm", '{"vulnerabilities":{}}').vulnerabilities, {});
  assert.deepEqual(auditReport("pnpm", '{"advisories":{}}').advisories, {});
});

test("a missing DNS record is [], a failed lookup is null", async () => {
  const fail = (code) => async () => {
    throw Object.assign(new Error(code), { code });
  };
  assert.deepEqual(await records(fail("ENOTFOUND"), "x"), []);
  assert.deepEqual(await records(fail("ENODATA"), "x"), []);
  assert.equal(await records(fail("ETIMEOUT"), "x"), null);
  assert.equal(await records(fail("ECONNREFUSED"), "x"), null);
});

test("a local audit during a Dependabot outage keeps the Dependabot findings and their triage", async () => {
  const name = `acc-deps-${process.pid}`;
  const dir = repoDir(name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
  try {
    const deps = () => getFindings().filter((f) => f.module === "deps" && f.target === name);
    const gh = (alerts) => ({ owner: async () => "o", apiAll: async () => alerts });
    const exec = async () => ({ stdout: '{"vulnerabilities":{"left-pad":{"severity":"moderate","range":"<2"}}}' });
    const advisory = { dependency: { package: { name: "lodash" }, manifest_path: "package-lock.json" }, security_advisory: { severity: "high", summary: "prototype pollution", ghsa_id: "GHSA-x" } };
    await scanDeps(name, { exec, log }, gh([advisory]));
    triage(deps()[0].id, "accepted");

    await scanDeps(name, { exec, log }, gh({ error: "gh timed out after 30s" }));
    assert.equal(deps().length, 2);
    assert.equal(deps().find((f) => f.title.startsWith("lodash")).status, "accepted");

    // Dependabot being switched off is an answer: only the local audit counts then.
    await scanDeps(name, { exec, log }, gh({ error: "gh: Dependabot alerts are disabled (HTTP 403)" }));
    assert.deepEqual(deps().map((f) => f.title), ["left-pad: vulnerable dependency"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
