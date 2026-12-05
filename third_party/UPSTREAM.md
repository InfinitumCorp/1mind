# Vendored upstream

## third_party/inf512-v1

Source: repo `InfinitumCorp/infinitum-crypto`, branch `feat/inf512-v1`
Upstream commit SHA: `6d7b7751354059ee594cf3635e9cdf07780da371`

Vendored files (byte-identical copies — do not edit; the frozen envelope and the
vectors in `vectors/inf512-v1.json` are the contract):

- `src/format.ts`  — envelope layout, header parse, `infoString`
- `src/node.ts`    — Node crypto: GCM, XTS+HMAC, HKDF-SHA-512, Argon2id, migration
- `src/web.ts`     — WebCrypto GCM path (byte-identical envelopes to node.ts)
- `src/index.ts`   — re-exports format + node
- `vectors/inf512-v1.json` — cross-language known-answer vectors (frozen)
- `SECURITY-ENCRYPTION.md`, `README.md` — upstream docs, copied unchanged

Why vendored instead of an npm dependency: `@infinitumcorp/crypto` is not published
to the npm registry. The TypeScript sources are kept byte-identical for the vector
contract; compiled JavaScript (`src/*.js`) generated from them with the upstream
tsconfig lives beside them so 1MIND (plain JS ESM) can import it directly without a
build step. Regenerate the JS with:

    cd third_party/inf512-v1 && npx -p typescript@5.6 tsc --target ES2022 \
      --module NodeNext --moduleResolution NodeNext --strict --declaration false \
      src/index.ts src/web.ts

If upstream changes, re-copy the sources, regenerate the JS, bump this SHA, and
re-run `test/inf512.test.js` against `vectors/inf512-v1.json`.
