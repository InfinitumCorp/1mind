# 1MIND

Infinitum Corporation's proprietary internal command platform. One console that controls every Infinitum product. **Not client facing.**

```
GitHub (InfinitumCorp/*) ──► PULL ──► BUILD ──► RED TEAM ──► FINDINGS
                                 ▲                               │
            CONJURE (intent → verified deliverable) ◄────────────┘
```

| Module | What it does |
|---|---|
| **Overview** | Ontology graph of every product by division, KPIs, threat posture, push and audit streams. |
| **Products** | Registry of all repos mapped to Infinitum products and divisions (`src/lib/products.js`). Drawer shows live commits, PRs, CI runs, GitHub security alerts, branch protection. |
| **Pipeline** | Pull every repo into `workspace/repos` and build it with its own toolchain (pnpm / npm / yarn / python / gradle / cargo / go). Fleet or per-product. |
| **Red Team** | Adversarial self-assessment of Infinitum assets: secret sweep, dependency audit, GitHub posture, external surface (DNS, TLS, headers, exposed `.git`/`.env`). Findings are triaged in place. |
| **Conjure** | The Conjure engine, built in (`src/conjure`): one-line intent → planned, forged, verified, repaired deliverable. Previews served from a separate origin (port 4401). |
| **Jobs** | Every long operation is a cancellable job with a live log. A process a finished command leaves running (and holding its output) is stopped after 5 seconds. |
| **Audit** | Append-only `data/audit.jsonl` of every action, login and scan. Actions taken by a signed-in person record their Cumulus ID (`by`). |

## Ontology

A Databricks-style ontology (object/link/metric/action types, lineage, governed actions, query engine, `/api/ontology/*` agent surface) lives in `src/lib/ontology/`; see [docs/ONTOLOGY.md](docs/ONTOLOGY.md).

## Run

```bash
npm install
npm start          # http://127.0.0.1:4400
```

Sign in with Cumulus ID (id.cumuluscloud.app). People without one press **Create a Cumulus ID** on the same screen and come back signed in. Set `CID_OWNERS` (comma-separated CIDs, usernames or emails) to say who may enter; nobody can until it is set. `CID_CLIENT_ID` defaults to `1mind`, `CID_ISSUER` to `https://id.cumuluscloud.app` (point it at a mirror that loads in Russia), and `ONEMIND_PUBLIC_URL` to `http://127.0.0.1:<port>` (the redirect is `<that>/auth/cid/callback`, which must be on the issuer's allowlist). `.1mind-token` / `ONEMIND_TOKEN` is now only the server's cookie-signing secret; nobody types it. GitHub access uses the machine's `gh` login; no GitHub token is stored by 1MIND. For live Conjure put `ANTHROPIC_API_KEY` in `.env`; without it Conjure runs on its offline mock provider.

The top bar carries the Cumulus://ID account bar (`public/cumulus-bar.js`, a copy of `https://id.cumuluscloud.app/id/bar.js`, because the CSP allows scripts from this origin only): the signed-in person's initial, a menu with their name and `@cumuluscloud.app` address, **Manage your Cumulus://ID**, Cumulus://Mail, the Infinitum product launcher and **Sign out** (`/logout`). 1MIND keeps its own session cookie; `GET /api/me` tells the bar who is signed in.

## Google free AI (Gemini free tier)

Set `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), a Google AI Studio key from the project on theinfinitumcorp@gmail.com, and Google becomes the first model for **Conjure** and **@search answers** (`src/lib/google-ai.js`). Models are picked automatically from the live model list (cached ~6 h): the "smart" tier prefers `gemini-4-*`, then the newest Flash (stable first), the newest Pro (a zero-quota 429 cools it for 24 h; the free tier has no Pro quota), `gemma-4-31b-it`, Flash-Lite, then the other Gemma; the "fast" tier prefers Flash-Lite, then `gemma-4-26b-a4b-it`, `gemma-4-31b-it`, then Flash. Non-chat models (tts, image, embedding, live, audio and so on) are never chosen, and Gemma's leading `<thought>` block is stripped. A 503 "high demand" cools a model for about a minute. `GEMINI_SMART_MODEL` / `GEMINI_FAST_MODEL` pin a model, `GEMINI_MODELS_JSON` is the list when the list call fails (default `gemini-flash-latest`, `gemini-flash-lite-latest`).

On 429, 403, 404, 5xx or a timeout the model is cooled down and the next Google model is tried, then the existing providers (Claude for Conjure; `AI_BASE_URL` / OmniRoute for @search). Google does not serve Russia: a "User location is not supported" error cools Google for an hour and everything fails over; nothing is proxied around the block. The OpenClaw gateway keeps its own `OPENCLAW_MODEL`. Clients never hold the key.

## Add any LLM by configuration

Set `AI_PROVIDERS_JSON` (a JSON array) or `AI_PROVIDERS_FILE` (path to a JSON file) and each entry becomes a model provider for Conjure and @search answers, with no code change. Fields: `name`, `kind` (`openai` for any OpenAI-compatible server, `anthropic` for the Messages API, `gemini`), `baseUrl`, `apiKeyEnv` (the NAME of the env var holding the key; omit for keyless local servers), `smart` / `fast` (a list tried in order, or `"auto"` to discover models from `GET /models`), `priority` (lower runs first; Google is 10, Claude 100, default 50), `headers`, `enabled`.

Keys are only read from the env var named in `apiKeyEnv`. An entry with a literal key (`apiKey`, an `Authorization` header, an `sk-...` value) is rejected, and keys are never logged. An entry with `apiKeyEnv` set must use an `https://` `baseUrl`; plain `http://` is only accepted for loopback hosts (`localhost`, `127.x`, `::1`) or keyless servers. A bad entry gets one warning and is skipped. Failover is the same as Google: 429/5xx/timeouts cool the model, the next model and then the next provider are tried.

```sh
# 1. OpenAI-compatible host (Mistral; the same shape works for OpenRouter, Groq, Together, DeepSeek, xAI, vLLM)
AI_PROVIDERS_JSON=[{"name":"mistral","kind":"openai","baseUrl":"https://api.mistral.ai/v1","apiKeyEnv":"MISTRAL_API_KEY","smart":["mistral-large-latest"],"fast":["mistral-small-latest"],"priority":20}]
# 2. Anthropic
AI_PROVIDERS_JSON=[{"name":"claude","kind":"anthropic","baseUrl":"https://api.anthropic.com/v1","apiKeyEnv":"ANTHROPIC_API_KEY","smart":["claude-opus-5-5"],"fast":["claude-haiku-5-5"],"priority":30}]
# 3. Local Ollama (no key; models discovered from /models)
AI_PROVIDERS_JSON=[{"name":"ollama","kind":"openai","baseUrl":"http://127.0.0.1:11434/v1","smart":"auto","fast":"auto","priority":90}]
```

Calls are non-streaming. Code is in `src/lib/llm-config.js`, `llm-router.js`, `llm-anthropic.js` and `llm-registry.js`.

Privacy: the Gemini free tier lets Google use prompts to improve its products. Never send end-to-end-encrypted content or keys to a model.

## OpenClaw

The **OPENCLAW** view (key 6) runs an [OpenClaw](https://github.com/openclaw/openclaw) agent gateway inside 1MIND and gives operators a console to talk to its agents.

- **Install** puts the pinned runtime (openclaw 2026.11.3, MIT, ~275 MB) in `workspace/openclaw`. It is not a 1MIND dependency, so nothing is downloaded until someone presses the button.
- **Start gateway** writes `workspace/openclaw/state/openclaw.json` and runs the gateway bound to loopback on `OPENCLAW_PORT` (18789), with token auth (a random token kept in `state/gateway-token`, or `OPENCLAW_GATEWAY_TOKEN`) and the OpenAI-compatible `/v1/chat/completions` endpoint switched on. The gateway stops when 1MIND stops. The managed gateway does not inherit `GH_TOKEN` / `GITHUB_TOKEN` (or the `_ENTERPRISE_` pair), `ONEMIND_TOKEN` or `INF512_MASTER_KEY`; for a GitHub Copilot model set `COPILOT_GITHUB_TOKEN`. It runs as the same user as 1MIND, so this does not stop an agent from reading files that user can read.
- The agent model is `OPENCLAW_MODEL`, default `anthropic/<CONJURE_MODEL>`; it uses the same `ANTHROPIC_API_KEY`.
- To use a gateway you already run, set `OPENCLAW_URL` (and `OPENCLAW_GATEWAY_TOKEN`). 1MIND refuses public addresses: OpenClaw's chat endpoint is full operator access to the gateway and must stay on loopback or a private network (10/8, 172.16/12, 192.168/16, 100.64/10, `*.ts.net`).
- Each turn keeps an OpenClaw session per thread. Install, start, stop and every chat turn are audited (agent and message length, never the content). Gateway output is shown with the gateway token and the values of 1MIND's model, search and GitHub keys redacted, one whole line at a time.

## Deploy (Russia)

1MIND runs on the Yandex Cloud VM `conjure-russia` at https://1mind-ru.infinitumcorporation.ai, with Conjure deliverables on https://1mind-ru-preview.infinitumcorporation.ai. Both hosts are DNS-only (grey-cloud) A records pointing at the VM, so they load in Russia without a VPN and everywhere else too. Config is in `deploy/russia/`:

- `install.sh`: run on the VM with `sudo bash deploy/russia/install.sh <branch>`. It is idempotent: it creates the `onemind` user, installs git, gh and python3, clones to `/opt/1mind`, runs `npm ci`, creates `/etc/1mind/env` with a random cookie secret, installs the systemd unit, gets a Let's Encrypt certificate (webroot `/var/www/acme`) and enables nginx.
- `1mind.service`: sandboxed systemd unit, bound to 127.0.0.1:4400 (preview on :4401). It trusts `X-Real-IP` only from the local nginx.
- `nginx-1mind.conf` + `1mind-proxy.conf`: TLS, HSTS, noindex, and rate limits on `/auth/` and the API. The preview host is GET-only and has no sign-in. It serves a deliverable only through the signed link the console's **Open** button gives out: the link covers that one deliverable, expires after 12 hours, and anyone holding it can open the files until then (except the engine's `conjure.json` manifest and run transcript). Rotating `ONEMIND_TOKEN` cancels all links. 1MIND never follows symlinks inside a deliverable (preview, download, refine) or inside a pulled repo (secret scan).
- `env.example`: the template for `/etc/1mind/env`. Set `CID_OWNERS` there; never commit the real file, and never add `ANTHROPIC_API_KEY` on a server in Russia (Conjure runs on its mock).

After the first install, sign GitHub in once as the service user: `sudo -u onemind -H gh auth login`, then `sudo systemctl restart 1mind`. Sign-in needs `https://1mind-ru.infinitumcorporation.ai` on the `1mind` client's origins in infinitum-nexus `packages/cid/src/id-clients.ts`.

## Geo routing

Off by default. Policy decisions, audit lines, and red-team scan logs stay the same until an operator turns it on. The switch never allows or blocks a target; it only annotates country and domain category.

- Console: **GEO OFF / GEO ON** in the top bar. The choice is stored in `data/settings.json`.
- Environment: `INFINITUM_GEO_ENABLED=on` or `off` overrides the saved switch for that process.
- CLI: `npm start -- --geo` or `npm start -- --no-geo` writes the saved switch.

Datasets are the v2fly `geoip.dat` and `dlc.dat` (saved as `geosite.dat`) releases pinned in `data/geo/lock.json`. They are not committed. `npm run geo:fetch` downloads them and stops if the official `.sha256sum` asset disagrees with the lockfile. Attribution is in `THIRD_PARTY_NOTICES.md`.

## Red team rules of engagement

- Repository modules only touch Infinitum repos pulled into the workspace.
- External modules only run against domains an operator added to scope with an ownership/authorization attestation (recorded with operator name and time).
- External checks are read-only and low-rate: DNS lookups, one TLS handshake, and a handful of GETs spaced 300 ms apart. No exploitation, brute force, fuzzing, or load.
- Every run, scope change and triage decision is audited.

## Security

- Binds to `127.0.0.1` only. Expose it remotely only behind an authenticated tunnel (e.g. Cloudflare Access / Tailscale).
- A data file that exists but cannot be read (wrong owner or mode, I/O error) stops the request with an error naming it. It is never treated as empty, so defaults are not saved over it.
- HttpOnly + SameSite=Lax session cookie (Lax so the Cumulus ID redirect can land), Cumulus ID sign-in (PKCE S256) with a signed, expiring session cookie, CSRF header on every state change, strict CSP, no third-party scripts. Sign-out also ends the session on the server: a copy of the cookie stops working, and the list of signed-out sessions (`data/revoked-sessions.json`, pruned as they expire) survives a restart.
- Child processes never go through a shell except package-manager shims on Windows, whose arguments are allow-listed.
- Git calls on `workspace/repos` run no hooks or fsmonitor command, switch off filters, credential helpers, ssh, askpass and gpg commands named by the config of the checkout or of any checked-out submodule, refuse one that sets `remote.*.uploadpack` or `core.gitProxy`, and get none of 1MIND's secrets, since a build's dependencies can write into a checkout's `.git`. Builds, the local dependency audit and the OpenClaw install also get no `GH_TOKEN` / `GITHUB_TOKEN` (or the `_ENTERPRISE_` pair); git calls keep them to fetch private repos. A build that downloads private packages needs its own variable, such as `NPM_TOKEN`. This is not isolation: builds still run as the same user as 1MIND.
- Secrets found by the sweep are masked in findings. Lines over 4000 characters (minified bundles, one-line JSON) are checked with the vendor-prefix rules only, not the generic `password = "..."` one. UTF-16 files with a byte-order mark are decoded and scanned. Tracked files over 10 MB, or that cannot be read, are not scanned: the job log names them and their earlier findings are kept.

`npm test` runs the vendored Conjure test suite.
