# Pinned Cortex runtime build

Reproduces the ordinary upstream Pi runtime from `lock.json`, applies the
approved Cortex patch, and publishes the RPC bundle consumed by
`server/cortex-core.mjs`.

## Desktop candidate boundary

This pinned ordinary build is **not** the desktop candidate runtime. It does
not register the built-in desktop extension and its compressor patch does not
include the candidate's persisted guard state. Do not use it as evidence of
candidate parity. Desktop staging rejects an engine missing its required
built-in markers.

An independently buildable **context-stability subset** is pinned by
`context-lock.json`. It applies `engine.patch` first, then the hash-verified
`context-persistence.patch`: the candidate's session projection, compressor
guard persistence, and context-engine exports. It is not the desktop candidate
and must not be used to bypass desktop resource checks. The default `lock.json`
continues to build the ordinary engine with its original in-memory guards.

```sh
node scripts/build-cortex-runtime.mjs --lock scripts/cortex-runtime/context-lock.json \
  --out-dir /absolute/path/to/isolated-output
```

Both variants use the source archive's `package-lock.json` with `npm ci
--ignore-scripts`, the pinned catalog, and the same build and RPC smoke test.
Do not use the default output path while another process may use `runtime/`.
This subset is not evidence of desktop Core, packaged resources, or candidate
parity; see `docs/ai/reports/PR2A2-runtime-inputs.md`.

`desktop-flag-compat.patch` is a separate, type-only compatibility patch for
the captured candidate source snapshot (now tracked in Git) whose unpatched
`packages/coding-agent/src/core/extensions/loader.ts` SHA-256 is
`4a42a4b546aede9d1bc42b4595818e2dcfe06bbfde9c0ffd598c031df4d4b34b`.
The patch SHA-256 is
`9639f760405110305015dafabf8cdfb49336a5c613ddef6588ba231c6ed050fd`.
Apply it only to an isolated, verified copy of that source after checking both
hashes and `git apply --check`. It keeps the existing runtime validation of
flag defaults, including rejection of invalid types. It does not make the
source tree reproducible or update `lock.json`; the rest of the
remaining desktop source delta still needs pinned inputs.
See `docs/ai/reports/PR2A-desktop-reproducibility.md` for the capture and
verification limits.

Pinned inputs:

- Pi commit `c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0` (Codeload tar.gz, sha256)
- `scripts/cortex-runtime/engine.patch` (sha256)
- `@earendil-works/pi-ai@1.5.2` npm tarball (sha512 SRI)

Requirements: Node with built-in `fetch` (18+), `npm`, `git`, `tar`.

## Build

Online (downloads into `.cache/cortex-runtime` only after verification):

```sh
node scripts/build-cortex-runtime.mjs
```

Offline with explicit archives:

```sh
node scripts/build-cortex-runtime.mjs --offline \
  --source-archive /abs/path/pi-c1d4b0ac.tar.gz \
  --catalog-archive /abs/path/pi-ai-1.5.2.tgz \
  --cache-dir /abs/path/cache
```

Offline from a pre-seeded cache (`.cache/cortex-runtime/` by default):

```sh
# pi-source-c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0.tar.gz
# pi-ai-1.5.2.tgz
node scripts/build-cortex-runtime.mjs --offline
```

`--offline` also appends `--offline` to `npm ci`, so the npm cache must already
contain the dependency tarballs. Omit `--offline` (but still pass explicit
archives) to forbid archive downloads while allowing npm registry access.

Useful flags: `--out-dir <dir>` (default `runtime`), `--cache-dir <dir>`,
`--lock <file>`, `--keep` (keep the fresh OS temp build tree), `--help`.

## Output

The bundle, upstream LICENSE, and runtime support dependencies are published to:

```text
runtime/packages/coding-agent/dist/bundle/rpc-entry.js
runtime/LICENSE
runtime/node_modules/jiti
runtime/node_modules/typebox
```

or under `<out-dir>`. `LICENSE` is copied byte-for-byte from the verified Pi
source archive's top-level `LICENSE` (no extra download). Each path is replaced
with a staged sibling rename.
Replacement is **rollback-safe**, not atomic for concurrent readers: the target
can be briefly absent during the two renames, and on failure the previous path
is restored. Simultaneous builds are not serialized. `jiti` and `typebox` are
copied whole from the fresh `npm ci` tree (including their license files), and
are the only support packages copied.

## Behavior

Every run uses a fresh `os.tmpdir()` tree and verifies the source sha256, the
catalog sha512 integrity, the patch sha256, and any locked overlay sha256 before use. It extracts
`package/dist/providers/data` into `packages/ai/src/providers/data`, runs
`git apply`, `npm ci --ignore-scripts`, and `npm run build:offline`, stages the
bundle, upstream `LICENSE`, and `jiti`/`typebox`, then starts the staged RPC
entry with a temporary `PI_CODING_AGENT_DIR` and a benign TypeScript extension.
The build only
publishes after `get_commands` reports that extension's registered command, so
a bundle that cannot load jiti fails closed. A hash mismatch, missing asset
(including a missing source `LICENSE`), failed build step, missing support
package, RPC startup failure, or missing registered command exits non-zero and
leaves published paths untouched.

## Tests

```sh
node --test scripts/cortex-runtime/build-cortex-runtime.test.mjs
```
