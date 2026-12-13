# Security: inf512-v1 encryption for 1MIND

**There is no "AES-512".** inf512-v1 means *512-bit key material*: a 512-bit master key,
AES-256-GCM envelopes, HKDF-SHA-512 key derivation, HMAC-SHA-512/SHA-512. 1MIND is plain-JS
Node with no XTS surface: every artifact it persists is a small record, not a sector-aligned
volume, so this repo uses **GCM everywhere** and does not fake XTS.

Reference library and envelope spec: vendored unmodified in
[`third_party/inf512-v1/`](third_party/UPSTREAM.md) (`InfinitumCorp/infinitum-crypto`,
branch `feat/inf512-v1`, upstream commit in `third_party/UPSTREAM.md`). Envelope bytes are
frozen and pinned by known-answer vectors in `test/inf512.test.js`.

## What is covered

| Data | Where | How |
|---|---|---|
| Store files (`settings.json`, `scope.json`, `findings.json`, `builds.json`) | `data/*.json` via `src/lib/store.js` | whole-file GCM envelope (base64 text), purpose `records`, id = store name |
| Audit log | `data/audit.jsonl` via `src/lib/store.js` | per-line GCM envelope as `<ts>|<base64>`, purpose `audit`, id = entry timestamp |
| Console access token | `.1mind-token` via `src/config.js` | GCM envelope, purpose `secret`, id `onemind-access` |
| OpenClaw gateway token | `workspace/openclaw/state/gateway-token` via `src/lib/openclaw.js` | GCM envelope, purpose `secret`, id `openclaw-gateway` |

Every envelope's HKDF info string is `inf512-v1|1mind|<purpose>|<id>` (`infoString`),
so a record's name or an audit line's timestamp is bound into its authentication.

## Master key storage and rotation

- Read once per call from `INF512_MASTER_KEY` (environment or `.env`): 64 random bytes,
  128 hex chars or base64. Malformed values fail fast at startup of any crypto call.
- Generate exactly one per installation:

  ```
  node scripts/gen-master.mjs     # prints an INF512_MASTER_KEY=... line for .env
  ```

- Never commit it. `.env` is git-ignored.
- Pipeline builds, the OpenClaw install and the managed OpenClaw gateway do not get it in their
  environment. They still run as the 1MIND user, so this does not stop hostile code from reading
  `.env` itself; only build repositories you trust.
- Rotation: there is no automatic re-wrap. Sealed data under the old key becomes unreadable
  when the env var changes: `load()` and `save()` refuse to touch the stores (see Fallback
  behavior) and audit lines are skipped. To rotate deliberately: with the old key, export each
  store to plaintext JSON, set the new key, delete `data/inf512-keycheck`, and re-save each
  store through the normal write path.
  Rotation invalidates generated secret files too: delete `.1mind-token` /
  `gateway-token`; both regenerate on next start (new sealed form).

## Migration

- Reading handles both shapes transparently: plaintext JSON/files written before inf512 load
  unchanged; each store migrates to a sealed envelope on its next save (write-path migration).
- Legacy plaintext audit lines remain readable alongside sealed ones forever; no bulk rewrite
  of history happens.
- Secret files seal on regeneration; existing plaintext token files keep working until then.

## What is deliberately NOT covered

- **Transport**: TLS/reverse-proxy termination is nginx's job; loopback HTTP inside 1MIND is
  untouched. Cumulus ID sign-in flow security is separate.
- **Searchable fields**: nothing encrypted here supports query-by-content; everything sealed
  is opaque at rest by design.
- **Conjured deliverables & workspace**: generated product code under `workspace/conjured`
  and `workspace/repos` is meant to be served/built; encrypting it would break preview and CI.
  Treat these volumes like public artifacts.
- **Job logs / process memory / stdout**: in-memory job logs are intentionally readable.
- **Key compromise in a running process, metadata** (file sizes, timing), and data before
  encryption / after decryption are out of scope, as in the reference implementation.
- **XTS + HMAC** (`alg 2`): unused in this repo — Node has no disk-volume surface here;
  browsers/Workers cannot do XTS. The primitives ship in the vendored library and are vector-
  tested, but 1MIND writes only GCM envelopes.

## Fallback behavior (non-negotiable honored)

Without `INF512_MASTER_KEY` nothing changes: all stores, the audit log and secret files stay
plaintext, and one warning is logged (`[inf512] ... INF512_MASTER_KEY is not set ...`).
A store that is already sealed is never treated as damaged just because the key is missing:
`load()` throws, naming the file and `INF512_MASTER_KEY`, and leaves it untouched (1MIND will
not start if `settings.json` is one of them). Put the key back to recover.
A wrong key is handled the same way as a missing one. `data/inf512-keycheck` is a known value
sealed with the installation's key (written on the first successful save or load of a sealed
store); when it does not open, `load()` and `save()` throw and leave the files untouched.
An installation that has not written it yet cannot tell a wrong key from damage.
A tampered sealed file fails closed: `load()` quarantines it (`.corrupt-*`) instead of
trusting or rewriting it, and unreadable audit lines are skipped individually.
