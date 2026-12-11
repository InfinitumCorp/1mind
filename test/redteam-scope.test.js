// addDomain/triage are wired straight into POST /api/redteam/scope and /api/redteam/findings/:id,
// so their thrown errors become HTTP responses: client mistakes must carry 4xx statuses, not 500.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addDomain, removeDomain, triage, getScope, getFindings } from "../src/lib/redteam.js";
import { readAudit } from "../src/lib/store.js";

test("addDomain rejects a bad domain with status 400", () => {
  for (const bad of ["", undefined, "not a domain", "-leading.example", "example..com", "a".repeat(64) + ".com"]) {
    try {
      addDomain(bad, { attestation: true });
      assert.fail(`expected rejection of ${JSON.stringify(bad)}`);
    } catch (e) {
      assert.equal(e.status, 400, `${JSON.stringify(bad)} -> ${e.message}`);
    }
  }
});

test("addDomain without attestation is a 400 and stores nothing", () => {
  try {
    addDomain("example.com", { attestation: false });
    assert.fail("expected rejection");
  } catch (e) {
    assert.equal(e.status, 400);
    assert.match(e.message, /attestation/);
  }
  assert.equal(getScope().domains.some((d) => d.domain === "example.com"), false);
});

test("addDomain happy path still works (400 on duplicates is not thrown)", () => {
  const scope = addDomain("scope-test.example.com", { operator: "tester", attestation: true });
  assert.ok(scope.domains.some((d) => d.domain === "scope-test.example.com"));
  // Adding the same domain again is idempotent, not an error.
  const again = addDomain("https://scope-test.example.com/some/path", { attestation: true });
  assert.equal(again.domains.filter((d) => d.domain === "scope-test.example.com").length, 1);
});

test("triage with an unknown id is a 404; bad status is a 400", async () => {
  try {
    triage("does-not-exist", "resolved");
    assert.fail("expected rejection");
  } catch (e) {
    assert.equal(e.status, 404);
  }
  try {
    triage(getFindings()[0]?.id || "also-missing", "not-a-status");
    assert.fail("expected rejection");
  } catch (e) {
    assert.equal(e.status, 400);
  }
});

test("removeDomain takes the spellings addDomain takes, and audits only a real removal", () => {
  addDomain("remove-me.example.com", { attestation: true });
  const removals = () => readAudit(10000).filter((e) => e.action === "scope.remove").length;
  const before = removals();
  removeDomain("not-in-scope.example.com");
  assert.equal(removals(), before, "a domain that was never in scope is not logged as removed");
  const scope = removeDomain("HTTPS://Remove-Me.Example.com/");
  assert.equal(scope.domains.some((d) => d.domain === "remove-me.example.com"), false);
  assert.equal(getScope().domains.some((d) => d.domain === "remove-me.example.com"), false);
  assert.equal(removals(), before + 1);
});
