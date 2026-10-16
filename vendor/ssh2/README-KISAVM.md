# vendor/ssh2 — ssh2 1.17.0 vendored + ML-KEM patch (KisaVM)

Upstream: https://github.com/mscdex/ssh2 @ 1.17.0 (files: `lib/`,
`package.json`, `LICENSE`, `install.js`; `examples/`, `test/`, `util/`
dropped — not needed at runtime).

## Why vendored instead of `patchedDependencies`

The patched module must live in this repo as committed bytes: reproducible
from a plain clone, no patch step at install, works with any package
manager. `node_modules/` is gitignored, so a patch file alone would leave
the actually-running code outside version control.

## Local modifications (vs upstream 1.17.0)

Post-quantum/traditional hybrid KEX `mlkem768x25519-sha256` (RFC 10042),
adapted from upstream PR https://github.com/mscdex/ssh2/pull/1471
(unmerged at vendoring time):

- `lib/protocol/constants.js`: `mlkemSupported` detection (self-tested at
  load, silently false on any failure), algorithm first in `DEFAULT_KEX`,
  exported flag.
- `lib/protocol/kex.js`: `MLKEMx25519Exchange` (wire layout per
  draft-ietf-sshm-mlkem-hybrid-kex-03) + `switch` case.

Difference from the PR: ML-KEM primitives (`keygen` excepted) use
`@noble/post-quantum` (pure JS) because Bun's `node:crypto` exposes
`generateKeyPairSync('ml-kem-768')` but no `encapsulate`/`decapsulate`.
`require('@noble/post-quantum/ml-kem.js')` resolves to the root
`node_modules` (regular dependency, pinned in `bun.lock`).

## Maintenance

- On `ssh2` upgrade: re-copy upstream `lib/`, re-apply the two hunks above
  (search `mlkem`), re-run `tests/e2e-ssh-serial.ts` + a real OpenSSH
  handshake (`ssh -vv` must show `kex: algorithm: mlkem768x25519-sha256`
  with no post-quantum warning).
- If upstream merges PQ KEX support, drop this vendoring and go back to
  the registry release.
