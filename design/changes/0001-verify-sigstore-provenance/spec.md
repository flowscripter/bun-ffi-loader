# Verify Sigstore Provenance Bundles of Downloaded Native Libraries

Refs flowscripter/bun-ffi-loader#33

## Problem

`verifySha256` checks a downloaded library against the `.shasum` published in the same release. That catches corruption, but anyone who can replace the release asset can replace the `.shasum` too. Since flowscripter/.github#206 (PR flowscripter/.github#230, ADR 0009 in `.github`), release workflows attest each binary asset and upload `<asset>.sigstore.json` next to it. A valid bundle can only be produced by a GitHub Actions run in the named repository, so checking it before `dlopen` proves where the library came from. We want this before third parties publish FFI plugins, because a loaded library runs with the host's full privileges.

## Acceptance criteria

1. With provenance verification on, `getLibPath` and `loadLibrary` download a library from a release that has `<asset>.sigstore.json` bundles, verify it, install it and load it.
2. Verification fails, and nothing is installed, when the bundle's signature, certificate chain or transparency log entry does not verify against the Sigstore public-good trust root.
3. A library whose sha256 is not among the attestation's subject digests is refused with `LibraryNotFoundError`, with the verification error as `cause`.
4. A bundle whose signing certificate names a different source repository than the configured one is refused with `LibraryNotFoundError`. When a workflow is configured, a bundle signed by a different workflow is refused the same way.
5. With verification on, a missing bundle (HTTP 404 or any other fetch failure) is refused with `LibraryNotFoundError`. There is no fallback to `.shasum` or to an unverified download.
6. Later starts don't verify the bundle again: the verified sha256 is stored beside the installed copy, as `verifySha256` stores it, and the installed copy is only rehashed against it when its `.verified` stamp differs. An installed copy with no stored digest, or one that fails the rehash, is downloaded and verified again once.
7. (proposed) An installed copy, and an installed copy whose stamp differs, are checked without any network access. Only a download needs the network, and it contacts nothing but `baseUri`.
8. (proposed) With verification off, behaviour, downloads and stored files are exactly as today, and the verifier code is not loaded.
9. (proposed) The embedded asset and the `releaseDir` build stay unverified, as they are now, and the README says so.
10. (proposed) The tests cover criteria 1 to 6 with committed bundle fixtures (a real GitHub Actions bundle plus tampered copies) and run offline under Bun.
11. (proposed) The README documents the option, what it checks and what it doesn't (see Non-goals), and `.claude/CLAUDE.md` is updated.
12. (proposed) `io-plugin-mediainfo-native`, `io-plugin-filesystem-native`, `flowscripter-io-cli-hash-native` and `template-bun-rust-library` turn verification on for their own repository, once each has an attested release, and their loader-options tests assert it.

## Non-goals

- Verifying the embedded asset or the local release build.
- Binding the bundle to the release tag in `baseUri`. The release workflows run on a push to `main` and create the tag during the run, so the certificate's source ref is `refs/heads/main`, never the tag (see Open questions 4).
- Verifying `.shasum` or `.sha256` files: ADR 0009 in `.github` attests binaries only.
- Attestations from GitHub's private Sigstore instance (private repositories). Only the public-good instance is trusted.
- Changing the release workflows; that was flowscripter/.github#206.

## Affected repos

From `repos-graph.py --print`:

- `bun-ffi-loader`: the change itself.
- `io-plugin-mediainfo-native`, `io-plugin-filesystem-native`, `flowscripter-io-cli-hash-native`, `template-bun-rust-library`: the four direct dependents. Each calls `loadLibrary`/`getLibPath` with `baseUri`, `verifySha256: true` and `version`, so each needs a dependency bump plus a small code change to pass the new option (criterion 12).
- `flowscripter-io-cli`: depends on `flowscripter-io-cli-hash-native` only, and doesn't call the loader with `baseUri` itself, so it needs a bump, not a code change.
- `template-bun-executable`, named in the issue, is not a dependent of `bun-ffi-loader` and is not affected.

Blocker for implementation: no release with `.sigstore.json` bundles exists yet. flowscripter/.github#230 is merged, but criteria 1 and 12 need an attested release of a dependent repo (flowscripter/.github#206 is still open).

## Open questions

1. **Trust root: bundled `trusted_root.json` or TUF with a cache?** Recommended: bundle Sigstore's public-good `trusted_root.json` in the package and verify with `@sigstore/verify` (plus `@sigstore/bundle`, `@sigstore/core`, `@sigstore/protobuf-specs`: 4 packages, about 1 MB, no network). The alternative, the `sigstore` package with a TUF cache under the install directory, adds about 48 more packages (`make-fetch-happen`, `tuf-js`, proxy agents and others) to a loader whose purpose is supply-chain safety, and a second network host. The cost of bundling: when Sigstore rotates a key or adds a log shard, new bundles fail to verify until `bun-ffi-loader` ships a refreshed root and the callers bump it. A scheduled check that compares the bundled file with the current TUF target and opens a PR keeps that short.
2. **Offline behaviour?** Recommended: as criteria 6 and 7, verify the bundle only on download (which needs the network anyway) and check installed copies against the stored digest offline. With the bundled root, verification itself never needs the network. (With TUF, the probe below shows `tufForceCache: true` works offline, but without it a refresh fails after about 3 s with no network.)
3. **Option shape?** Recommended: `verifyProvenance?: { repository: string; workflow?: string }`, where `repository` is `owner/name` and is checked against the certificate's Source Repository URI extension (OID 1.3.6.1.4.1.57264.1.12), and `workflow` is `owner/repo/.github/workflows/<file>.yml` checked against the Build Signer URI (OID 1.3.6.1.4.1.57264.1.9) ignoring its `@ref`. For flowscripter repos the signer is the reusable workflow (`flowscripter/.github/.github/workflows/release-bun-rust-library.yml@refs/heads/v1`), not the calling repo's workflow, so callers pass that path. The issuer is always `https://token.actions.githubusercontent.com`. Setting it implies the sha256 check: the digest comes from the bundle, so no `.shasum` is fetched, and `verifySha256` is ignored when both are set.
4. **What stops a downgrade to an older release's asset and bundle?** Both are validly signed by the same repository and workflow. Recommended: rely on the existing `version` option, whose `version()` symbol check (ADR 0001) refuses a library from another release, and say so in the README. Pinning the certificate's Source Repository Digest to a commit isn't possible from `baseUri` alone.
5. **Does sigstore-js work under Bun?** Answered by a local probe under Bun 1.5.0 with `sigstore` 5.0.3 and a real GitHub Actions SLSA bundle (v0.3, DSSE): `sigstore.verify` with TUF and `certificateOIDs` passes, a wrong source repository is refused (`UNTRUSTED_SIGNER_ERROR`), `@sigstore/verify` with a bundled `trusted_root.json` passes in about 14 ms with no network, and a tampered payload is refused (`TLOG_BODY_ERROR`). Recommended: no other verifier is needed. The subject digest check (criterion 3) is not part of sigstore-js for DSSE bundles, so the loader parses the in-toto statement and compares digests itself.
6. **First runtime dependency.** `bun-ffi-loader` has none today. Recommended: accept the four `@sigstore/*` packages as runtime dependencies, loaded with a dynamic `import()` only when `verifyProvenance` is set (criterion 8).
