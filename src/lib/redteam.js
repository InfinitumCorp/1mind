// 1MIND Red Team: adversarial assessment of Infinitum's OWN assets.
// Every target must be in the authorized scope (Infinitum repos, or a domain an operator added with
// an ownership attestation). External probes are passive/low-rate GETs: no exploitation, no fuzzing,
// no credential attacks, no denial of service.
import fs from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import tls from "node:tls";
import crypto from "node:crypto";
import { load, save, audit } from "./store.js";
import { httpError } from "./http-body.js";
import { noteGeo } from "./geo.js";
import { listRepos, repoDir, owner, api, apiAll, validRepo, branchProtection } from "./github.js";

/* ---------- scope ---------- */

const DOMAIN = /^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;

export function getScope() {
  return load("scope", { domains: [] });
}

/** The scope's spelling of a domain: lower case, without an http(s):// scheme or a path. */
const scopeName = (domain) => String(domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

export function addDomain(domain, { operator, attestation }) {
  const d = scopeName(domain);
  if (!DOMAIN.test(d)) throw httpError(400, "not a valid domain name");
  if (attestation !== true) throw httpError(400, "ownership/authorization attestation is required to add a target");
  const scope = getScope();
  if (!scope.domains.some((x) => x.domain === d)) {
    scope.domains.push({ domain: d, addedAt: new Date().toISOString(), operator: operator || "operator", attested: true });
    save("scope", scope);
    audit("scope.add", { domain: d, operator });
  }
  return scope;
}

/**
 * Removes a domain, written any way addDomain accepts it. Removing one that is not in scope
 * changes nothing and is not audited, so the audit log never records a removal that did not happen.
 */
export function removeDomain(domain) {
  const d = scopeName(domain);
  const scope = getScope();
  const kept = scope.domains.filter((x) => x.domain !== d);
  if (kept.length === scope.domains.length) return scope;
  scope.domains = kept;
  save("scope", scope);
  audit("scope.remove", { domain: d });
  return scope;
}

function assertDomainInScope(d) {
  if (!getScope().domains.some((x) => x.domain === d)) throw new Error(`${d} is not in the authorized scope`);
}

/* ---------- findings ---------- */

export const SEVERITIES = ["critical", "high", "medium", "low", "info"];

export function getFindings() {
  return load("findings", []);
}

/** The same secret in the same file, whichever line it is on now. */
const sameSecret = (f) => `${f.title}|${String(f.location || "").replace(/:\d+$/, "")}|${f.fp}`;

/**
 * Replace all findings from (module, target) with a fresh set, keeping triage status of ones still
 * present. A finding with a fingerprint (`fp`) is followed when its line moves, and a different
 * value on a triaged line starts out open. `unchecked(finding)` is true for an earlier finding this run could not look at again;
 * it stays as it was.
 */
function commitFindings(module, target, fresh, unchecked = () => false) {
  const all = getFindings();
  const prior = new Map(all.filter((f) => f.module === module && f.target === target).map((f) => [f.key, f]));
  const kept = all.filter((f) => !(f.module === module && f.target === target));
  const now = new Date().toISOString();
  const seen = new Map();
  const claimed = new Set();
  const entries = fresh.map(({ stable, ...f }) => {
    // `stable` names a finding whose title carries a changing number ("expires in 9 days").
    const hash = crypto.createHash("sha1").update(`${module}|${target}|${stable || f.title}|${f.location || ""}`).digest("hex").slice(0, 12);
    // Two alerts can share a title and file (code scanning); each needs its own id to be triaged.
    const n = (seen.get(hash) || 0) + 1;
    seen.set(hash, n);
    const key = n > 1 ? `${hash}-${n}` : hash;
    let old = prior.get(key);
    if (old?.fp && f.fp && old.fp !== f.fp) old = undefined;
    if (old) claimed.add(old);
    return { f, key, old };
  });
  // Only after every finding still on its own line has claimed it: the ones that moved.
  for (const e of entries) {
    if (e.old || !e.f.fp) continue;
    e.old = [...prior.values()].find((p) => p.fp && !claimed.has(p) && sameSecret(p) === sameSecret(e.f));
    if (e.old) claimed.add(e.old);
  }
  for (const { f, key, old } of entries) {
    kept.push({ id: key, key, module, target, firstSeen: old?.firstSeen || now, lastSeen: now, status: old?.status || "open", ...f });
  }
  const ids = new Set(kept.map((f) => f.id));
  const carried = [...prior.values()].filter((f) => !ids.has(f.id) && unchecked(f));
  save("findings", [...kept, ...carried]);
  return fresh.length + carried.length;
}

export function triage(id, status) {
  if (!["open", "accepted", "resolved", "false-positive"].includes(status)) throw httpError(400, "bad status");
  const all = getFindings();
  const f = all.find((x) => x.id === id);
  if (!f) throw httpError(404, "no such finding");
  f.status = status;
  save("findings", all);
  audit("finding.triage", { id, status });
  return f;
}

/* ---------- module: secret exposure in source ---------- */

const SECRET_RULES = [
  ["critical", "AWS access key ID", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["critical", "GitHub token", /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/],
  ["critical", "Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  // Either a known prefix or an unbroken run: "sk-" also starts CSS classes, and Anthropic keys have their own rule.
  ["critical", "OpenAI API key", /\bsk-(?:(?:proj|svcacct|admin|or-v1)-[A-Za-z0-9_-]{32,}|[A-Za-z0-9]{32,})/],
  ["critical", "Stripe live secret", /\b(sk|rk)_live_[A-Za-z0-9]{20,}/],
  ["critical", "Private key block", /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY( BLOCK)?-----/],
  ["high", "Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["high", "Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["high", "Supabase service role JWT", /service_role[^\n]{0,40}eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/],
  ["medium", "Hard-coded credential assignment", /\b(password|passwd|secret|api_?key|access_?token|auth_?token)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i],
];
const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|woff2?|ttf|otf|mp4|mov|mp3|wav|apk|jar|lock|map)$/i;
// "test" only where no letter precedes it (test_key, sk_test_, TEST-1), so "latest" or "attestation"
// on the line does not hide a real credential.
const PLACEHOLDER = /(example|placeholder|your[_-]|xxxx|changeme|dummy|(?<![a-z])test|<.*>|\$\{|process\.env)/i;

const mask = (s) => (s.length <= 8 ? "****" : s.slice(0, 6) + "…" + "*".repeat(6));
/** Tells two matches apart without storing either. */
const fingerprint = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Secret-pattern hits in one file's text: [{ severity, title, location, detail, fp }], values masked. */
export function secretsIn(rel, text) {
  const out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 4000) continue;
    for (const [severity, name, re] of SECRET_RULES) {
      if (severity === "medium" && PLACEHOLDER.test(line)) continue;
      // Every distinct value on the line: two keys in one list are two secrets to rotate.
      const values = new Set([...line.matchAll(new RegExp(re.source, re.flags + "g"))].map((m) => m[0]));
      for (const v of values) out.push({ severity, title: `${name} in source`, location: `${rel}:${i + 1}`, detail: `match ${mask(v)}`, fp: fingerprint(v) });
    }
  }
  return out;
}

export async function scanSecrets(repo, { exec, log, signal }) {
  const dir = repoDir(repo);
  if (!fs.existsSync(path.join(dir, ".git"))) throw new Error(`${repo} is not pulled; pull it first`);
  const { stdout } = await exec("git", ["-C", dir, "ls-files", "-z"], { capture: true, quiet: true });
  const files = stdout.split("\0").filter(Boolean);
  log(`scanning ${files.length} tracked files in ${repo}`);
  const out = [];
  for (const [i, rel] of files.entries()) {
    // The reads below are synchronous: give the server a turn, and let Cancel land.
    if (i % 50 === 49) await new Promise((r) => setImmediate(r));
    if (signal?.aborted) throw new Error("cancelled");
    const base = path.basename(rel);
    if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) {
      out.push({ severity: "high", title: "Environment file committed to git", location: rel, detail: "Tracked .env file; rotate anything in it and remove from history." });
    }
    if (/\.(pem|p12|pfx|keystore|jks)$/i.test(base)) {
      out.push({ severity: "high", title: "Key/certificate material committed", location: rel, detail: "Tracked key store or PEM file." });
    }
    if (SKIP_EXT.test(rel)) continue;
    const abs = path.join(dir, rel);
    let text;
    try {
      const st = fs.statSync(abs);
      if (st.size > 1_000_000) continue;
      text = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    out.push(...secretsIn(rel, text));
  }
  const n = commitFindings("secrets", repo, out);
  log(`${n} finding(s)`);
  return { findings: n };
}

/* ---------- module: dependency vulnerabilities ---------- */

/**
 * True when a GitHub API result means "could not check" (network, rate limit, 5xx) rather than an
 * answer. A 403/404/410/451 is an answer: the feature is off, or the branch is not protected.
 * A scan that could not check must not replace earlier findings with its empty result.
 */
export const unanswered = (r) => Boolean(r?.error) && (!/HTTP (403|404|410|451)/.test(r.error) || /rate limit/i.test(r.error));

const GITHUB = { api, apiAll, owner, listRepos };

/** The JSON report of `npm audit` / `pnpm audit`. Throws when the audit itself did not run. */
export function auditReport(tool, stdout) {
  let j;
  try {
    j = JSON.parse(stdout);
  } catch {
    throw new Error(`${tool} audit returned no JSON; earlier findings kept`);
  }
  if (j?.error || !(j?.vulnerabilities || j?.advisories)) throw new Error(`${tool} audit failed: ${j?.error?.summary || j?.error?.message || j?.message || "no report"}; earlier findings kept`);
  return j;
}

export async function scanDeps(repo, { exec, log }, gh = GITHUB) {
  const dir = repoDir(repo);
  if (!fs.existsSync(path.join(dir, ".git"))) throw new Error(`${repo} is not pulled; pull it first`);
  const out = [];
  const o = await gh.owner();
  const alerts = await gh.apiAll(`repos/${o}/${repo}/dependabot/alerts?state=open&per_page=100`);
  if (Array.isArray(alerts)) {
    for (const a of alerts) {
      const sev = (a.security_advisory?.severity || "medium").toLowerCase();
      out.push({
        severity: SEVERITIES.includes(sev) ? sev : "medium",
        title: `${a.dependency?.package?.name}: ${a.security_advisory?.summary || a.security_advisory?.ghsa_id}`,
        location: a.dependency?.manifest_path,
        detail: `Dependabot ${a.security_advisory?.ghsa_id}; fixed in ${a.security_vulnerability?.first_patched_version?.identifier || "n/a"}`,
        url: a.html_url,
      });
    }
    log(`dependabot: ${alerts.length} open alert(s)`);
  } else {
    log(`dependabot unavailable (${alerts?.error || "disabled"}); falling back to local audit`);
    if (fs.existsSync(path.join(dir, "package-lock.json"))) {
      const r = await exec("npm", ["audit", "--json", "--omit=dev"], { cwd: dir, capture: true, quiet: true, allowFail: true });
      const j = auditReport("npm", r.stdout);
      for (const [name, v] of Object.entries(j.vulnerabilities || {})) {
        // npm says "moderate" where 1MIND (and Dependabot) say "medium".
        const sev = v.severity === "moderate" ? "medium" : v.severity;
        out.push({ severity: SEVERITIES.includes(sev) ? sev : "medium", title: `${name}: vulnerable dependency`, location: "package-lock.json", detail: `range ${v.range}; fix ${v.fixAvailable ? "available" : "not available"}` });
      }
    } else if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) {
      const r = await exec("pnpm", ["audit", "--json", "--prod"], { cwd: dir, capture: true, quiet: true, allowFail: true });
      const j = auditReport("pnpm", r.stdout);
      for (const a of Object.values(j.advisories || {})) {
        const sev = a.severity === "moderate" ? "medium" : a.severity;
        out.push({ severity: SEVERITIES.includes(sev) ? sev : "medium", title: `${a.module_name}: ${a.title}`, location: "pnpm-lock.yaml", detail: `patched ${a.patched_versions}`, url: a.url });
      }
    } else if (unanswered(alerts)) throw new Error(`could not reach Dependabot and there is no lockfile to audit; earlier findings kept`);
    else log("no lockfile to audit");
  }
  // A local audit standing in for an unreachable Dependabot says nothing about its alerts.
  const missed = unanswered(alerts) ? (f) => /^Dependabot /.test(f.detail || "") : undefined;
  const n = commitFindings("deps", repo, out, missed);
  log(`${n} finding(s)`);
  return { findings: n };
}

/* ---------- module: repository posture ---------- */

export async function scanPosture({ log, signal }, gh = GITHUB) {
  const repos = await gh.listRepos({ fresh: true });
  const o = await gh.owner();
  let total = 0;
  for (const r of repos) {
    if (signal?.aborted) throw new Error("cancelled");
    if (r.archived) continue;
    const out = [];
    if (!r.private) out.push({ severity: "medium", title: "Repository is public", detail: "Confirm this product is meant to be public." });
    const prot = await branchProtection(gh.api, `repos/${o}/${r.name}`, r.defaultBranch);
    if (!prot.protected) out.push({ severity: "low", title: `Default branch '${r.defaultBranch}' is unprotected`, detail: "No branch protection: force-push and direct pushes allowed." });
    const sa = await gh.apiAll(`repos/${o}/${r.name}/secret-scanning/alerts?state=open&per_page=100`);
    if (Array.isArray(sa)) for (const a of sa) out.push({ severity: "critical", title: `GitHub secret scanning: ${a.secret_type_display_name || a.secret_type}`, location: a.html_url, url: a.html_url });
    const cs = await gh.apiAll(`repos/${o}/${r.name}/code-scanning/alerts?state=open&per_page=100`);
    if (Array.isArray(cs)) for (const a of cs) out.push({ severity: (a.rule?.security_severity_level || "medium").toLowerCase(), title: `Code scanning: ${a.rule?.description}`, location: a.most_recent_instance?.location?.path, url: a.html_url });
    const failed = [...prot.answers, sa, cs].find(unanswered);
    if (failed) {
      log(`${r.name}: could not check (${failed.error}); earlier findings kept`, "stderr");
      continue;
    }
    total += commitFindings("posture", r.name, out);
    log(`${r.name}: ${out.length} finding(s)`);
  }
  return { findings: total, repos: repos.length };
}

/* ---------- module: external surface (in-scope domains only) ---------- */

// CSP directive names are case-insensitive (CSP3 2.2), hence /frame-ancestors/i below.
const SECURITY_HEADERS = [
  ["strict-transport-security", "medium", "HSTS missing"],
  ["content-security-policy", "medium", "Content-Security-Policy missing"],
  ["x-content-type-options", "low", "X-Content-Type-Options missing"],
  ["referrer-policy", "low", "Referrer-Policy missing"],
  ["permissions-policy", "info", "Permissions-Policy missing"],
];
/**
 * Looks like a dotenv file: a "KEY=value" line, also in the forms dotenv and shells accept
 * ("export KEY=value", "KEY = value", lower-case or dotted keys). An HTML page is not one.
 */
export const envFile = (b) => /^[ \t]*(?:export[ \t]+)?[A-Za-z_][\w.-]*[ \t]*=/m.test(b) && !/<html|<!doctype/i.test(b);
/** RFC 6797 6.1.1: max-age is required, and max-age=0 tells the browser to forget the host. */
export const hstsOn = (v) => {
  const m = /(?:^|;)\s*max-age\s*=\s*"?(\d+)"?\s*(?:;|$)/i.exec(String(v || ""));
  return Boolean(m) && Number(m[1]) > 0;
};
/**
 * Clickjacking protection: X-Frame-Options DENY or SAMEORIGIN (browsers ignore any other value,
 * including the obsolete ALLOW-FROM, and a list of differing values), or a CSP frame-ancestors directive that does not allow
 * every origin ("*"). Several policies may arrive comma-joined; each is enforced.
 */
export const framingBlocked = (xfo, csp) => {
  const xfos = String(xfo || "").split(",").map((v) => v.trim().toLowerCase());
  if (/^(deny|sameorigin)$/.test(xfos[0]) && xfos.every((v) => v === xfos[0])) return true;
  return String(csp || "")
    .split(/[;,]/)
    .map((d) => d.trim().split(/\s+/))
    .some(([name, ...src]) => /^frame-ancestors$/i.test(name) && !src.includes("*"));
};
/**
 * Reads a Set-Cookie header the way RFC 6265 5.2 does: attribute names are matched whole and
 * case-insensitively ("; SecureX" or a value containing "secure" is not Secure). A cookie the
 * server is deleting (Max-Age <= 0, or Expires in the past with no Max-Age) is never stored,
 * so its flags don't matter.
 */
export function cookieAttrs(header, now = Date.now()) {
  const [pair, ...attrs] = String(header || "").split(";");
  const eq = pair.indexOf("=");
  const name = (eq < 0 ? pair : pair.slice(0, eq)).trim();
  let secure = false;
  let httpOnly = false;
  let maxAge;
  let expires;
  for (const a of attrs) {
    const i = a.indexOf("=");
    const key = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : a.slice(i + 1).trim();
    if (key === "secure") secure = true;
    else if (key === "httponly") httpOnly = true;
    else if (key === "max-age" && /^-?\d+$/.test(val)) maxAge = Number(val);
    else if (key === "expires") {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) expires = t;
    }
  }
  const deleting = maxAge !== undefined ? maxAge <= 0 : expires !== undefined && expires <= now;
  return { name, secure, httpOnly, deleting };
}
/**
 * A Server / X-Powered-By value that names a version ("nginx/1.25.3", "Apache/2", "PHP 8.2"),
 * not just a product whose name has a digit in it ("AmazonS3", "Server3").
 */
export const versioned = (v) => /\/\s*v?\d|(?:^|[\s(])v?\d+(?:\.\d+)+/i.test(String(v || ""));
// Common accidental exposures. Each check has a content test so a SPA's catch-all 200 is not a false positive.
const EXPOSURES = [
  ["/.git/HEAD", "critical", "Git metadata exposed", (b) => /^ref: refs\//.test(b)],
  ["/.git/config", "critical", "Git config exposed", (b) => /\[core\]/.test(b)],
  ["/.env", "critical", "Environment file exposed", envFile],
  ["/.env.production", "critical", "Production env file exposed", envFile],
  ["/.DS_Store", "low", ".DS_Store exposed", (b) => b.includes("Bud1")],
  ["/.vscode/sftp.json", "high", "Editor deploy credentials exposed", (b) => /"host"/.test(b)],
  ["/server-status", "medium", "Apache server-status exposed", (b) => /Apache Server Status/i.test(b)],
  ["/package.json", "low", "package.json exposed", (b) => /"dependencies"/.test(b)],
  ["/.well-known/security.txt", null, null, null],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A DNS lookup that tells "no such record" ([]) apart from "the lookup failed" (null), so a
 * resolver timeout is not reported as a missing SPF record.
 */
export async function records(lookup, name, log = () => {}) {
  try {
    return await lookup(name);
  } catch (e) {
    if (e.code === "ENOTFOUND" || e.code === "ENODATA") return [];
    log(`dns lookup for ${name} failed: ${e.code || e.message}`, "stderr");
    return null;
  }
}

function certInfo(host, signal) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host, port: 443, servername: host, timeout: 8000, rejectUnauthorized: false, signal }, () => {
      const c = sock.getPeerCertificate();
      resolve({ authorized: sock.authorized, error: sock.authorizationError || null, protocol: sock.getProtocol(), validTo: c?.valid_to, issuer: c?.issuer?.O || c?.issuer?.CN, subject: c?.subject?.CN });
      sock.end();
    });
    sock.on("error", (e) => resolve({ error: e.code || e.message }));
    sock.on("timeout", () => {
      sock.destroy();
      resolve({ error: "timeout" });
    });
  });
}

/** The first `max` bytes of a response; the rest is never downloaded. */
export async function head(res, max = 4000) {
  if (!res.body) return "";
  const chunks = [];
  let size = 0;
  for await (const c of res.body) {
    chunks.push(c);
    size += c.length;
    if (size >= max) break; // leaving the loop cancels the stream
  }
  return Buffer.concat(chunks).subarray(0, max).toString("utf8");
}

async function get(url, signal) {
  const ctl = AbortSignal.any([signal, AbortSignal.timeout(10000)].filter(Boolean));
  const res = await fetch(url, { redirect: "manual", signal: ctl, headers: { "user-agent": "1MIND-RedTeam/0.1 (Infinitum internal; authorized self-assessment)" } });
  return { status: res.status, headers: res.headers, body: await head(res) };
}

/**
 * The absolute URL a redirect points to, if it is HTTPS on the scanned site: the domain itself, a
 * subdomain of it (owned by whoever owns the domain), or the parent when the domain is its "www."
 * name. Anything else (another site, another scheme than `protocol`) is not followed.
 */
export function sameSiteRedirect(domain, location, base, protocol = "https:") {
  let u;
  try {
    u = new URL(String(location || ""), base);
  } catch {
    return null;
  }
  if (!location || u.protocol !== protocol || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const ok = host === domain || host.endsWith(`.${domain}`) || domain === `www.${host}`;
  return ok ? u.href : null;
}

/** A server error or a rate limit says nothing about what the page would have shown. */
const noAnswer = (status) => status === 429 || status >= 500;

const SURFACE = { resolve: (fn, name) => dns[fn](name), certInfo, get, pause: sleep };

export async function scanSurface(domain, { log, signal }, net = SURFACE) {
  assertDomainInScope(domain);
  const out = [];
  // Matchers for earlier findings whose check could not run this time.
  const missed = [];
  const keep = (match) => missed.push(match);
  const titled = (re) => (f) => re.test(f.title);
  try {
    const q = (fn, name = domain) => records((n) => net.resolve(fn, n), name, log);
    const a = await q("resolve4");
    const aaaa = await q("resolve6");
    const cname = await q("resolveCname");
    log(`dns A=${a?.join(",") || "-"} AAAA=${aaaa?.length ?? "-"} CNAME=${cname?.join(",") || "-"}`);
    noteGeo(log, { domain, ips: [...(a ?? []), ...(aaaa ?? [])] });
    if (a === null || aaaa === null || cname === null) keep(titled(/^Domain does not resolve$/));
    if (a?.length === 0 && aaaa?.length === 0 && cname?.length === 0) out.push({ severity: "info", title: "Domain does not resolve" });
    const txt = await q("resolveTxt");
    if (!txt) keep(titled(/^No SPF record$/));
    // RFC 7208 4.5: the version term is "v=spf1" (case-insensitive) ending in a space or the record end.
    if (txt && !txt.some((t) => /^v=spf1(\s|$)/i.test([].concat(t).join("").trim()))) out.push({ severity: "low", title: "No SPF record", detail: "Domain can be spoofed in email." });
    // DMARC and CAA are inherited from parent domains: a scoped "app.example.com" is covered by
    // records on example.com (DMARC organizational-domain fallback, RFC 7489 6.6.3; CAA tree
    // climbing, RFC 8659 3). Walk up to the last two labels; a failed lookup on the way is "unknown".
    const inherited = async (fn, prefix = "", keepIf = () => true) => {
      const labels = domain.split(".");
      for (let i = 0; i < labels.length - 1; i++) {
        const r = await q(fn, prefix + labels.slice(i).join("."));
        if (r === null) return null;
        const found = r.filter(keepIf);
        if (found.length) return found;
      }
      return [];
    };
    // Only a "v=DMARC1" TXT is a policy; other TXT at _dmarc (or a wildcard) must not stop the walk.
    const dmarc = await inherited("resolveTxt", "_dmarc.", (t) => /^v=DMARC1(;|\s|$)/i.test([].concat(t).join("").trim()));
    if (!dmarc) keep(titled(/^No DMARC record$/));
    if (dmarc?.length === 0) out.push({ severity: "low", title: "No DMARC record", detail: "Add _dmarc TXT with p=quarantine or p=reject." });
    const caa = await inherited("resolveCaa");
    if (!caa) keep(titled(/^No CAA record$/));
    if (caa?.length === 0) out.push({ severity: "info", title: "No CAA record", detail: "Any CA can issue certificates for this domain." });
  } catch (e) {
    log(`dns error ${e.message}`, "stderr");
  }

  const cert = await net.certInfo(domain, signal);
  log(`tls ${JSON.stringify(cert)}`);
  if (cert.error && !cert.validTo) {
    out.push({ severity: "high", title: "TLS handshake failed", detail: cert.error });
    keep(titled(/^(TLS certificate|Legacy TLS)/));
  } else {
    if (!cert.authorized) out.push({ severity: "high", title: "TLS certificate not trusted", detail: String(cert.error) });
    const days = Math.floor((new Date(cert.validTo) - Date.now()) / 86400000);
    if (days < 0) out.push({ severity: "critical", title: "TLS certificate expired", detail: cert.validTo });
    else if (days < 14) out.push({ severity: "high", title: `TLS certificate expires in ${days} days`, stable: "TLS certificate expires soon", detail: cert.validTo });
    if (/TLSv1(\.1)?$/.test(cert.protocol || "")) out.push({ severity: "medium", title: `Legacy TLS negotiated (${cert.protocol})` });
  }

  try {
    // A plain-HTTP hop on the same site first (http://apex -> http://www -> https://www) is fine.
    let url = `http://${domain}/`;
    let plain = await net.get(url, signal);
    let https = false;
    for (let i = 0; i < 5 && plain.status >= 300 && plain.status < 400; i++) {
      const loc = plain.headers.get("location");
      if (/^https:/i.test(String(loc || "").trim())) {
        https = true;
        break;
      }
      const next = sameSiteRedirect(domain, loc, url, "http:");
      if (!next) break;
      plain = await net.get((url = next), signal);
    }
    if (noAnswer(plain.status)) keep(titled(/^HTTP does not redirect/));
    else if (!https) out.push({ severity: "medium", title: "HTTP does not redirect to HTTPS", detail: `status ${plain.status}` });
  } catch (e) {
    log(`http check: ${e.message}`, "stderr");
    keep(titled(/^HTTP does not redirect/));
  }

  // Everything read from the home page's response headers.
  const fromHome = (f) => f.location === "/" || /^Version disclosure/.test(f.title);
  try {
    const first = await net.get(`https://${domain}/`, signal);
    log(`GET / -> ${first.status}`);
    // The page a browser ends up rendering: follow HTTPS redirects within the same site (an apex
    // that 301s to www), since CSP, X-Frame-Options and the like on a redirect response do nothing.
    const hops = [first];
    let home = first;
    for (let i = 0; i < 5 && home.status >= 300 && home.status < 400; i++) {
      const next = sameSiteRedirect(domain, home.headers.get("location"), home.url || `https://${domain}/`);
      if (!next) break;
      try {
        home = { ...(await net.get(next, signal)), url: next };
      } catch (e) {
        throw new Error(`${next}: ${e.message}`);
      }
      log(`GET ${next} -> ${home.status}`);
      hops.push(home);
    }
    // An error page has its own headers: report what it sends, but don't call earlier findings fixed.
    if (noAnswer(home.status)) keep(fromHome);
    for (const [h, sev, title] of SECURITY_HEADERS) {
      // HSTS protects only the host that sends it, so the scanned host's own response decides it.
      const res = h === "strict-transport-security" ? first : home;
      if (!res.headers.get(h)) {
        // Report-Only reports violations but blocks nothing, so it is not a policy in force.
        const reportOnly = h === "content-security-policy" && home.headers.get("content-security-policy-report-only");
        out.push({ severity: sev, title, location: "/", ...(reportOnly ? { detail: "Only Content-Security-Policy-Report-Only is set; it reports violations but enforces nothing." } : {}) });
      }
      else if (h === "strict-transport-security" && !hstsOn(res.headers.get(h))) {
        out.push({ severity: sev, title, location: "/", detail: "max-age is 0 or missing, which turns HSTS off." });
      } else if (h === "x-content-type-options" && !/^\s*nosniff\s*(?:,|$)/i.test(home.headers.get(h))) {
        // Fetch spec: browsers act only on "nosniff" (the first value); anything else is ignored.
        out.push({ severity: sev, title, location: "/", detail: `Value "${home.headers.get(h).slice(0, 60)}" is ignored; only "nosniff" works.` });
      }
    }
    if (!framingBlocked(home.headers.get("x-frame-options"), home.headers.get("content-security-policy"))) out.push({ severity: "low", title: "Clickjacking protection missing", detail: "No X-Frame-Options or CSP frame-ancestors.", location: "/" });
    // Every hop is the site's own server, and a cookie set on a redirect is stored all the same.
    for (const h of ["x-powered-by", "server"]) {
      const v = hops.map((r) => r.headers.get(h)).find(versioned);
      if (v) out.push({ severity: "info", title: `Version disclosure in ${h}`, detail: v });
    }
    const cookies = new Map();
    for (const c of hops.flatMap((r) => r.headers.getSetCookie?.() || [])) {
      const a = cookieAttrs(c);
      cookies.set(a.name, a); // a later hop's Set-Cookie replaces an earlier one of the same name
    }
    for (const { name, secure, httpOnly, deleting } of cookies.values()) {
      if (deleting) continue;
      if (!secure) out.push({ severity: "low", title: `Cookie '${name}' lacks Secure`, location: "/" });
      if (!httpOnly) out.push({ severity: "info", title: `Cookie '${name}' lacks HttpOnly`, location: "/" });
    }
  } catch (e) {
    out.push({ severity: "high", title: "HTTPS request failed", detail: e.message });
    keep(fromHome);
  }

  for (const [p, sev, title, test] of EXPOSURES) {
    if (signal?.aborted) throw new Error("cancelled");
    await net.pause(300);
    const earlier = p === "/.well-known/security.txt" ? titled(/^No security\.txt$/) : (f) => f.location === p;
    try {
      const r = await net.get(`https://${domain}${p}`, signal);
      log(`GET ${p} -> ${r.status}`);
      if (noAnswer(r.status)) {
        keep(earlier);
        continue;
      }
      if (p === "/.well-known/security.txt") {
        if (r.status !== 200 || !/contact:/i.test(r.body)) out.push({ severity: "info", title: "No security.txt", detail: "Publish a vulnerability disclosure contact." });
        continue;
      }
      if (r.status === 200 && test(r.body)) out.push({ severity: sev, title, location: p });
    } catch (e) {
      log(`GET ${p}: ${e.message}`, "stderr");
      keep(earlier);
    }
  }
  if (signal?.aborted) throw new Error("cancelled");

  const n = commitFindings("surface", domain, out, (f) => missed.some((match) => match(f)));
  log(`${n} finding(s)`);
  return { findings: n };
}

/**
 * Scan several in-scope domains. One domain that fails (removed from scope mid-run, a bug in one
 * check) is logged and skipped instead of failing the whole run; if none could be scanned, it fails.
 */
export async function scanSurfaces(domains, ctx, scan = scanSurface) {
  let n = 0;
  const failed = [];
  for (const d of domains) {
    if (ctx.signal?.aborted) throw new Error("cancelled");
    ctx.log(`━━ ${d}`);
    try {
      n += (await scan(d, ctx)).findings;
    } catch (e) {
      if (ctx.signal?.aborted) throw new Error("cancelled");
      ctx.log(e.message, "error");
      failed.push({ domain: d, error: e.message });
    }
  }
  if (failed.length && failed.length === domains.length) throw new Error(domains.length > 1 ? `no domain could be scanned: ${failed[0].error}` : failed[0].error);
  return { findings: n, ...(failed.length ? { failed: failed.map((f) => f.domain) } : {}) };
}

export { validRepo };
