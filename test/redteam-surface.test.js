// An external-surface scan of a host that does not answer must not clear what an earlier scan saw.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addDomain, scanSurface, scanSurfaces, getFindings, triage, head, envFile, hstsOn, framingBlocked, cookieAttrs, versioned, sameSiteRedirect } from "../src/lib/redteam.js";

const domain = "surface-test.example.com";
addDomain(domain, { operator: "test", attestation: true });
const mine = () => getFindings().filter((f) => f.target === domain);
const titles = () => mine().map((f) => f.title).sort();
const log = () => {};
const run = (net) => scanSurface(domain, { log, signal: new AbortController().signal }, net);

const page = (status, body = "", headers = {}) => ({ status, body, headers: new Headers(headers) });
/** A host with a leaked .env, no security headers and no mail records. */
const leaking = {
  resolve: async (fn) => (fn === "resolve4" ? ["192.0.2.1"] : []),
  certInfo: async () => ({ authorized: true, protocol: "TLSv1.3", validTo: new Date(Date.now() + 5 * 86400000).toUTCString() }),
  get: async (url) => {
    if (url.startsWith("http://")) return page(200);
    if (url.endsWith("/.env")) return page(200, "DATABASE_URL=x\n");
    return page(url.endsWith(`${domain}/`) ? 200 : 404);
  },
  pause: async () => {},
};
const fail = (code) => async () => {
  throw Object.assign(new Error(code), { code });
};
const unreachable = { resolve: fail("ETIMEOUT"), certInfo: async () => ({ error: "timeout" }), get: fail("fetch failed"), pause: async () => {} };

test("a scan of an unreachable host keeps earlier findings and their triage", async () => {
  await run(leaking);
  const before = titles();
  assert.ok(before.includes("Environment file exposed"));
  assert.ok(before.includes("HSTS missing"));
  assert.ok(before.includes("No SPF record"));
  const env = mine().find((f) => f.title === "Environment file exposed");
  triage(env.id, "accepted");

  await run(unreachable);
  for (const t of before) assert.ok(titles().includes(t), `lost: ${t}`);
  assert.ok(titles().includes("TLS handshake failed"));
  assert.ok(titles().includes("HTTPS request failed"));
  assert.equal(mine().find((f) => f.id === env.id).status, "accepted");
  assert.equal(new Set(mine().map((f) => f.id)).size, mine().length, "no duplicates");
});

test("a host answering 503 to everything does not read as fixed", async () => {
  await run({ ...leaking, get: async () => page(503) });
  assert.ok(titles().includes("Environment file exposed"));
});

test("once the host answers, fixed findings and the outage findings go away", async () => {
  const headers = {
    "strict-transport-security": "max-age=1",
    "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "()",
  };
  await run({
    resolve: async (fn, name) => (fn === "resolveTxt" ? [[name.startsWith("_dmarc") ? "v=DMARC1; p=reject" : "v=spf1 -all"]] : fn === "resolveCaa" ? [{}] : ["192.0.2.1"]),
    certInfo: async () => ({ authorized: true, protocol: "TLSv1.3", validTo: new Date(Date.now() + 90 * 86400000).toUTCString() }),
    get: async (url) => {
      if (url.startsWith("http://")) return page(301, "", { location: `https://${domain}/` });
      if (url.endsWith("security.txt")) return page(200, "Contact: mailto:security@example.com");
      return url.endsWith(`${domain}/`) ? page(200, "", headers) : page(404);
    },
    pause: async () => {},
  });
  assert.deepEqual(titles(), []);
});

test("only the start of a response body is read", async () => {
  let pulls = 0;
  const endless = new ReadableStream({ pull: (c) => (pulls++, c.enqueue(new Uint8Array(1024).fill(97))) });
  assert.equal((await head(new Response(endless))).length, 4000);
  assert.ok(pulls < 20, `read ${pulls} chunks`);
});

test("a certificate expiring soon stays one finding, with its triage, as the days count down", async () => {
  const expiring = (days) => ({ ...leaking, certInfo: async () => ({ authorized: true, protocol: "TLSv1.3", validTo: new Date(Date.now() + days * 86400000 + 3600000).toUTCString() }) });
  const soon = () => mine().filter((f) => /^TLS certificate expires in/.test(f.title));
  await run(expiring(9));
  assert.equal(soon().length, 1);
  const first = soon()[0];
  assert.equal(first.title, "TLS certificate expires in 9 days");
  assert.equal(first.stable, undefined);
  triage(first.id, "accepted");

  await run(expiring(8));
  assert.equal(soon().length, 1);
  assert.equal(soon()[0].title, "TLS certificate expires in 8 days");
  assert.equal(soon()[0].id, first.id);
  assert.equal(soon()[0].status, "accepted");
  assert.equal(soon()[0].firstSeen, first.firstSeen);
});

test("a subdomain inherits CAA and DMARC from its parent domain", async () => {
  const sub = "app.inherit-test.example.org";
  addDomain(sub, { operator: "test", attestation: true });
  const subTitles = () => getFindings().filter((f) => f.target === sub).map((f) => f.title);
  const asked = [];
  // Records only on the parent: _dmarc.app.* holds an unrelated TXT, which is not a DMARC policy.
  const parentOnly = (failParent) => ({
    ...leaking,
    resolve: async (fn, name) => {
      asked.push(`${fn} ${name}`);
      if (fn === "resolve4") return ["192.0.2.1"];
      if (failParent && name.endsWith("inherit-test.example.org") && !name.startsWith("app.") && !name.startsWith("_dmarc.app.")) {
        throw Object.assign(new Error("ETIMEOUT"), { code: "ETIMEOUT" });
      }
      if (fn === "resolveCaa") return name === "example.org" ? [{ critical: 0, issue: "letsencrypt.org" }] : [];
      if (fn === "resolveTxt" && name === `_dmarc.${sub}`) return [["google-site-verification=x"]];
      if (fn === "resolveTxt" && name === "_dmarc.inherit-test.example.org") return [["v=DMARC1; p=reject"]];
      return [];
    },
  });
  await scanSurface(sub, { log, signal: new AbortController().signal }, parentOnly(false));
  assert.ok(!subTitles().includes("No CAA record"), "CAA on example.org covers the subdomain");
  assert.ok(!subTitles().includes("No DMARC record"), "DMARC on the parent covers the subdomain");
  assert.ok(!asked.includes("resolveCaa org"), "the walk stops before the top-level domain");

  // With no records anywhere both are reported; a failed parent lookup later does not clear them.
  await scanSurface(sub, { log, signal: new AbortController().signal }, { ...leaking, resolve: async (fn) => (fn === "resolve4" ? ["192.0.2.1"] : []) });
  assert.ok(subTitles().includes("No CAA record"));
  assert.ok(subTitles().includes("No DMARC record"));
  await scanSurface(sub, { log, signal: new AbortController().signal }, parentOnly(true));
  assert.ok(subTitles().includes("No CAA record"), "unknown is not fixed");
  assert.ok(subTitles().includes("No DMARC record"), "unknown is not fixed");
});

test("the SPF version term is matched exactly and case-insensitively", async () => {
  const withSpf = (spf) => ({ ...leaking, resolve: async (fn, name) => (fn === "resolve4" ? ["192.0.2.1"] : fn === "resolveTxt" && !name.startsWith("_dmarc") ? [[spf]] : []) });
  await run(withSpf("v=spf10 -all"));
  assert.ok(titles().includes("No SPF record"), "v=spf10 is not an SPF record");
  await run(withSpf("V=SPF1 include:_spf.example.com -all"));
  assert.ok(!titles().includes("No SPF record"), "upper case is a valid SPF record");
  await run(withSpf("v=spf1"));
  assert.ok(!titles().includes("No SPF record"), "a bare v=spf1 is a valid SPF record");
});

test("a fleet surface scan skips a domain that fails and still scans the rest", async () => {
  const ctx = { log: () => {}, signal: new AbortController().signal };
  const scan = async (d) => {
    if (d === "gone.example.com") throw new Error("gone.example.com is not in the authorized scope");
    return { findings: 2 };
  };
  assert.deepEqual(await scanSurfaces(["a.example.com", "gone.example.com", "b.example.com"], ctx, scan), { findings: 4, failed: ["gone.example.com"] });
  await assert.rejects(scanSurfaces(["gone.example.com"], ctx, scan), /not in the authorized scope/);
  const ac = new AbortController();
  await assert.rejects(
    scanSurfaces(["a.example.com", "b.example.com"], { ...ctx, signal: ac.signal }, async () => {
      ac.abort();
      throw new Error("cancelled");
    }),
    /cancelled/,
  );
});

test("a leaked .env is recognised in the forms dotenv accepts, an HTML page is not", () => {
  for (const b of ["DATABASE_URL=x\n", "export STRIPE_KEY=sk_x\n", "# comment\nexport\tAPI_KEY=1", "API_KEY = abc", "node_env=production", "  NEXT_PUBLIC.URL=x"]) {
    assert.ok(envFile(b), JSON.stringify(b));
  }
  for (const b of ["", "Not Found", "<!DOCTYPE html><title>x</title>\nA=1", "<html><body>A=1</body></html>", "export default {}", "1A=2"]) {
    assert.ok(!envFile(b), JSON.stringify(b));
  }
});

test("an exported-style .env is reported, and an upper-case CSP Frame-Ancestors counts as clickjacking protection", async () => {
  const d = "envexport-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  const got = () => getFindings().filter((f) => f.target === d).map((f) => f.title);
  await scanSurface(d, { log, signal: new AbortController().signal }, {
    ...leaking,
    get: async (url) => {
      if (url.startsWith("http://")) return page(200);
      if (url.endsWith("/.env")) return page(200, "export DATABASE_URL=postgres://x\n");
      return url.endsWith(`${d}/`) ? page(200, "", { "content-security-policy": "default-src 'self'; Frame-Ancestors 'none'" }) : page(404);
    },
  });
  assert.ok(got().includes("Environment file exposed"));
  assert.ok(!got().includes("Clickjacking protection missing"));
});

test("HSTS with max-age=0 or no max-age counts as missing", async () => {
  assert.ok(hstsOn("max-age=31536000; includeSubDomains"));
  assert.ok(hstsOn('includeSubDomains; Max-Age="600"'));
  for (const v of ["max-age=0", "max-age=0; includeSubDomains", "includeSubDomains", "", "max-age=abc"]) assert.ok(!hstsOn(v), v);
  const d = "hsts-off-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  await scanSurface(d, { log, signal: new AbortController().signal }, {
    ...leaking,
    get: async (url) => (url.endsWith(`${d}/`) ? page(200, "", { "strict-transport-security": "max-age=0" }) : page(404)),
  });
  const f = getFindings().find((x) => x.target === d && x.title === "HSTS missing");
  assert.ok(f);
  assert.match(f.detail, /max-age/);
});

test("a Content-Security-Policy-Report-Only header alone is reported as CSP missing", async () => {
  const d = "csp-report-only-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  await scanSurface(d, { log, signal: new AbortController().signal }, {
    ...leaking,
    get: async (url) => (url.endsWith(`${d}/`) ? page(200, "", { "content-security-policy-report-only": "default-src 'self'" }) : page(404)),
  });
  const f = getFindings().find((x) => x.target === d && x.title === "Content-Security-Policy missing");
  assert.ok(f);
  assert.match(f.detail, /Report-Only/);
});

test("clickjacking protection needs X-Frame-Options DENY/SAMEORIGIN or a frame-ancestors that is not *", async () => {
  for (const [xfo, csp] of [["DENY"], ["sameorigin"], ["SAMEORIGIN, SAMEORIGIN"], [null, "frame-ancestors 'none'"], [null, "default-src 'self'; Frame-Ancestors https://a.example"], ["ALLOWALL", "frame-ancestors 'self'"]]) {
    assert.ok(framingBlocked(xfo, csp), `${xfo} | ${csp}`);
  }
  for (const [xfo, csp] of [[null, null], ["ALLOWALL"], ["ALLOW-FROM https://a.example"], ["DENY, SAMEORIGIN"], [null, "frame-ancestors *"], [null, "default-src 'self'"], [null, "default-src 'self' frame-ancestors"]]) {
    assert.ok(!framingBlocked(xfo, csp), `${xfo} | ${csp}`);
  }
  const d = "xfo-allowall-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  await scanSurface(d, { log, signal: new AbortController().signal }, {
    ...leaking,
    get: async (url) => (url.endsWith(`${d}/`) ? page(200, "", { "x-frame-options": "ALLOWALL", "content-security-policy": "default-src 'self'; frame-ancestors *" }) : page(404)),
  });
  assert.ok(getFindings().some((x) => x.target === d && x.title === "Clickjacking protection missing"));
});

test("X-Content-Type-Options with a value other than nosniff counts as missing", async () => {
  const d = "xcto-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  const scan = (v) => scanSurface(d, { log, signal: new AbortController().signal }, {
    ...leaking,
    get: async (url) => (url.endsWith(`${d}/`) ? page(200, "", { "x-content-type-options": v }) : page(404)),
  });
  const has = () => getFindings().some((x) => x.target === d && x.title === "X-Content-Type-Options missing");
  await scan("sniff");
  assert.ok(has());
  await scan("NoSniff");
  assert.ok(!has());
});

test("cookie flags are read as whole attribute names, and a cookie being deleted is not reported", async () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  assert.deepEqual(cookieAttrs("sid=1; Path=/; Secure; HttpOnly", now), { name: "sid", secure: true, httpOnly: true, deleting: false });
  const lookalike = cookieAttrs("sid=1; SecureX=1; HttpOnlyish; Path=/secure", now);
  assert.equal(lookalike.secure, false);
  assert.equal(lookalike.httpOnly, false);
  assert.equal(cookieAttrs("sid=; Max-Age=0", now).deleting, true);
  assert.equal(cookieAttrs("sid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT", now).deleting, true);
  // Max-Age wins over Expires (RFC 6265 5.3 step 3).
  assert.equal(cookieAttrs("sid=1; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT", now).deleting, false);

  const d = "cookie-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  const headers = new Headers([
    ["set-cookie", "old=; Path=/; Max-Age=0"],
    ["set-cookie", "gone=; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
    ["set-cookie", "fake=1; SecureX=1; Path=/"],
  ]);
  await scanSurface(d, { log, signal: new AbortController().signal }, {
    ...leaking,
    get: async (url) => (url.endsWith(`${d}/`) ? { status: 200, body: "", headers } : page(404)),
  });
  const t = getFindings().filter((x) => x.target === d).map((x) => x.title);
  assert.ok(!t.some((x) => /'old'|'gone'/.test(x)), t.join(", "));
  assert.ok(t.includes("Cookie 'fake' lacks Secure"));
});

test("version disclosure needs a version, not just a digit in the product name", () => {
  for (const v of ["nginx/1.25.3", "Apache/2", "Microsoft-IIS/10.0", "PHP/8.2.1", "PHP 8.2", "Express v4.18.2"]) assert.ok(versioned(v), v);
  for (const v of ["AmazonS3", "cloudflare", "Server3", "", undefined]) assert.ok(!versioned(v), String(v));
});

test("a home page that redirects within the site is read from the page it lands on; HSTS from the host itself", async () => {
  const d = "apex-redirect-test.example.com";
  assert.equal(sameSiteRedirect(d, "https://www.apex-redirect-test.example.com/", `https://${d}/`), `https://www.${d}/`);
  assert.equal(sameSiteRedirect(d, "/home", `https://${d}/`), `https://${d}/home`);
  assert.equal(sameSiteRedirect(`www.${d}`, `https://${d}/`, `https://www.${d}/`), `https://${d}/`);
  for (const loc of [`http://www.${d}/`, "https://evil.example/", `https://x${d}/`, "https://example.com/", `https://u:p@www.${d}/`, "", null]) {
    assert.equal(sameSiteRedirect(d, loc, `https://${d}/`), null, String(loc));
  }

  addDomain(d, { operator: "test", attestation: true });
  const good = {
    "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "()",
    "strict-transport-security": "max-age=600",
  };
  const scan = (apexHeaders) =>
    scanSurface(d, { log, signal: new AbortController().signal }, {
      ...leaking,
      get: async (url) => {
        if (url === `https://${d}/`) return page(301, "", { location: `https://www.${d}/`, ...apexHeaders });
        if (url === `https://www.${d}/`) return { status: 200, body: "", headers: new Headers([...Object.entries(good), ["set-cookie", "sid=1; Path=/"]]) };
        return page(404);
      },
    });
  const t = () => getFindings().filter((x) => x.target === d).map((x) => x.title);
  await scan({ "strict-transport-security": "max-age=600" });
  for (const x of ["Content-Security-Policy missing", "X-Content-Type-Options missing", "Referrer-Policy missing", "Permissions-Policy missing", "Clickjacking protection missing", "HSTS missing"]) {
    assert.ok(!t().includes(x), `${x}: ${t().join(", ")}`);
  }
  assert.ok(t().includes("Cookie 'sid' lacks Secure"), "cookies on the final page are read");
  // HSTS on www does not protect the apex.
  await scan({});
  assert.ok(t().includes("HSTS missing"));
  assert.ok(!t().includes("Content-Security-Policy missing"));
});

test("HTTP that reaches HTTPS through a same-site http hop, or with an upper-case scheme, redirects to HTTPS", async () => {
  const d = "http-chain-test.example.com";
  addDomain(d, { operator: "test", attestation: true });
  const scan = (plain) =>
    scanSurface(d, { log, signal: new AbortController().signal }, { ...leaking, get: async (url) => plain[url] || page(404) });
  const has = () => getFindings().some((x) => x.target === d && x.title === "HTTP does not redirect to HTTPS");
  await scan({ [`http://${d}/`]: page(301, "", { location: `http://www.${d}/` }), [`http://www.${d}/`]: page(301, "", { location: `https://www.${d}/` }) });
  assert.ok(!has());
  await scan({ [`http://${d}/`]: page(301, "", { location: `HTTPS://${d}/` }) });
  assert.ok(!has());
  // Off-site plain-HTTP hop, or a loop that never reaches HTTPS, still fails.
  await scan({ [`http://${d}/`]: page(302, "", { location: "http://elsewhere.example/" }) });
  assert.ok(has());
  await scan({ [`http://${d}/`]: page(302, "", { location: `http://${d}/` }) });
  assert.ok(has());
});
