# Plan: Verify Sigstore Provenance Bundles of Downloaded Native Libraries

Refs flowscripter/bun-ffi-loader#33. Spec: [spec.md](spec.md).

## Answers Carried From the Spec

Nick approved spec PR #36 without changes, so this plan takes the recommended answers to all six open questions:

1. The trust root is Sigstore's public-good `trusted_root.json`, bundled in the package. Verification uses `@sigstore/verify`, with no TUF client.
2. The bundle is verified only on download. Installed copies are checked offline against the stored digest.
3. The option is `verifyProvenance?: { repository: string; workflow?: string }`. Setting it implies the sha256 check, and `verifySha256` is then ignored.
4. Downgrades are stopped by the existing `version` option, not by the bundle.
5. sigstore-js works under Bun. The loader checks the subject digest itself.
6. The `@sigstore/*` packages become runtime dependencies, loaded with a dynamic `import()`.

The plan also makes some decisions of its own. They are listed under [Decisions Made Here](#decisions-made-here) for Nick to confirm on this PR.

## Findings From the Code and the Releases

- **Attested releases exist now.** `flowscripter-io-cli-hash-native` v2.2.4 and `io-plugin-filesystem-native` v1.5.4 each publish five `<asset>.sigstore.json` bundles, one per binary asset. `template-bun-rust-library` v1.4.3 predates the attestation change and has none. `io-plugin-mediainfo-native` has never released (see WP5).
- **What a real bundle holds** (`arm64.so.sigstore.json` from hash-native v2.2.4): media type `application/vnd.dev.sigstore.bundle.v0.3+json`, a DSSE envelope with an in-toto statement whose predicate is `https://slsa.dev/provenance/v1`, one subject `{ name: "*.arm64.so", digest: { sha256 } }`, one tlog entry and a leaf certificate. The subject name is a glob and doesn't match the asset name, so only the digest is compared. The certificate holds:
  - issuer (OID `1.3.6.1.4.1.57264.1.8`): `https://token.actions.githubusercontent.com`
  - SAN and Build Signer URI (OID `...1.9`): `https://github.com/flowscripter/.github/.github/workflows/release-bun-rust-library.yml@refs/heads/v1`
  - Source Repository URI (OID `...1.12`): `https://github.com/flowscripter/flowscripter-io-cli-hash-native`
  - Source Repository Ref (OID `...1.14`): `refs/heads/main`
- **The download URL is not the library name.** `buildRemoteLibName` maps Linux to `<arch>.so`, Windows to `<lib>.<arch>.dll` and macOS to `lib<lib>.dylib`. The bundle URL is `<remote url>.sigstore.json`, the same way `.shasum` is found today.
- **Installed copies already use a digest file.** In `src/lib-path.ts`, `isValid` reads `<lib>.shasum` and the `.verified` stamp. If provenance verification writes the attested digest to `<lib>.shasum`, criteria 6 and 7 need no new install-side code: the installed path just runs whenever `verifySha256` or `verifyProvenance` is set.
- **`download` already checks a temp file before renaming it** (`writeAtomic` with a `check` callback). The provenance check fits there, so a failed check leaves nothing installed (criterion 2).
- **There is no prerelease channel.** The shared `release-bun-library.yml` writes `.releaserc` with `branches: [main]` only, so `@next` doesn't exist (see Cross-Repo Testing).
- **Each dependent passes its loader options as an object literal and asserts them in a test.** `template-bun-rust-library` and `io-plugin-mediainfo-native` use `src/lib.ts` with `tests/loader_options_test.ts`, which compares the stubbed `loadLibrary` options with `toEqual`. `flowscripter-io-cli-hash-native` uses `src/loader-options.ts` (`buildLoaderOptions`) with `tests/loader_options_test.ts`. `io-plugin-filesystem-native` uses `src/lib.ts` (exported `loaderOptions`) with `tests/lib.test.ts`. Every one sets `verifySha256: true` and `version`. None of their tests download anything: they load `target/release` or a stub. So turning the option on can't break their CI.
- **`@sigstore/verify` exports** `Verifier`, `toSignedEntity`, `toTrustMaterial`, `VerificationError` and `PolicyError`, and `@sigstore/bundle` exports `bundleFromJSON`. The latest versions are `@sigstore/verify` 4.1.5, `@sigstore/bundle` 5.0.1, `@sigstore/core` 4.0.2 and `@sigstore/protobuf-specs` 0.5.2, and they have no other dependencies.

## Work Packages

Package ids are `WP1` to `WP5`, in release order from `repos-graph.py --print`. `WP2` to `WP5` each need `WP1` released, but they don't need each other.

### WP1: `bun-ffi-loader` - the `verifyProvenance` option

- **Repo:** `flowscripter/bun-ffi-loader`
- **Changes:**
  - `src/lib-path.ts`:
    - `LoadLibraryOptions.verifyProvenance?: { repository: string; workflow?: string }`, with TSDoc saying what is checked, that it implies the sha256 check, and that `verifySha256` is then ignored.
    - `resolveLib` validates the option before any lookup and throws a plain `Error`, as for an invalid `version`. `repository` must be `owner/name`. `workflow` must be `owner/repo/.github/workflows/<file>.yml` or `.yaml`, with no `@`.
    - Let `verifyDigest = verifySha256 || verifyProvenance !== undefined`. The installed-copy branch uses `verifyDigest` in place of `verifySha256`, and so does the stamp write after a download. `isValid` doesn't change.
    - `download(url, destination, mode)`: with `verifyProvenance`, fetch `url + ".sigstore.json"` with `fetchOk` before the library. Any failure throws, and `resolveLib` wraps it in `LibraryNotFoundError` (criterion 5). Verify it with `verifyBundle` from `src/provenance.ts`, then fetch the library. The `writeAtomic` check hashes the temp file and throws unless the digest is one of the attested ones (criterion 3). It then writes `<lib>.shasum` exactly as the `.shasum` path does today. `.shasum` isn't fetched in this mode. The `verifySha256`-only path stays byte-for-byte as it is (criterion 8).
    - `src/provenance.ts` is loaded with `await import("./provenance.ts")` inside the provenance branch only (criterion 8).
  - `src/provenance.ts` (new): `verifyBundle(json: unknown, policy): Promise<string[]>`. It reads the bundle with `bundleFromJSON`, builds trust material with `toTrustMaterial` from the bundled root and verifies with `new Verifier(trustMaterial).verify(toSignedEntity(bundle), ...)`. Signature, certificate chain or tlog failures throw (criterion 2). After that it checks the signer: the issuer must be `https://token.actions.githubusercontent.com` and the Source Repository URI must equal `https://github.com/<repository>`. When `workflow` is set, the Build Signer URI with its `@<ref>` removed must equal `https://github.com/<workflow>` (criterion 4). The check uses the `VerificationPolicy` extensions where they cover a field and reads the certificate otherwise. Finally it checks that the DSSE `payloadType` is `application/vnd.in-toto+json`, parses the statement and returns every `subject[].digest.sha256`, lower-cased. A bundle with none is refused.
  - `src/trusted_root.json` (new): Sigstore public-good `trusted_root.json`, copied from `sigstore/root-signing` (`targets/trusted_root.json` on `main`). The commit it came from is recorded in the README.
  - `package.json`: `dependencies` gets `@sigstore/verify` and `@sigstore/bundle` (they pull in `@sigstore/core` and `@sigstore/protobuf-specs`), and `bun.lock` is updated. `src/` is already in `files`, so the JSON ships. `tsconfig.json` gets `resolveJsonModule` if the import needs it. Check after `bun run build` that `dist/src/trusted_root.json` exists and that `dist/src/provenance.js` imports it.
  - `index.ts`: no new export. The option type travels with `LoadLibraryOptions`.
  - `README.md`: a new `### Provenance Verification` section after `### Sha256 Verification`. It covers what is checked (signature, chain and tlog against the bundled public-good root, subject digest, issuer, source repository and optionally the signer workflow) and the network (only `baseUri`, only on download). It also lists what isn't checked: the embedded asset and `releaseDir` build (criterion 9), the release tag (the cert ref is `refs/heads/main`), downgrades (use `version`), private-repo attestations, and `.shasum` files. It explains that the reusable workflow is the signer, so flowscripter repos pass `flowscripter/.github/.github/workflows/<file>.yml`, and when the bundled root needs refreshing. It ends with an example and a typedoc link fix (`api_doc_links.py --fix`).
  - `.claude/CLAUDE.md`: a `verifyProvenance` bullet under Library Lookup, and the refresh step for `src/trusted_root.json`.
  - `design/adr/0002-sigstore-provenance-verification.md` (new): the bundled root rather than TUF, `@sigstore/verify` loaded on demand, the policy shape, the attested digest stored as `.shasum`, and no tag binding.
- **Covers:** AC 1 (loader side, and against real releases before ready), 2, 3, 4, 5, 6, 7, 8, 9, 10, 11.
- **Commit type:** `feat` (minor release, 1.5.0).
- **Tests** (`tests/provenance_test.ts` new, plus cases in `tests/lib_path_test.ts`, using its `Bun.serve` fixture server so they stay offline):
  - Fixtures in `tests/fixtures/provenance/`: `flowscripter_io_cli_hash_native.x64.dll` (146 KB) and its `.sigstore.json` from hash-native v2.2.4. The server returns them for whatever remote name the test platform asks for.
  - AC 1: the genuine pair with `repository: "flowscripter/flowscripter-io-cli-hash-native"` and `workflow: "flowscripter/.github/.github/workflows/release-bun-rust-library.yml"` installs the library, its `.shasum` holds the attested digest, and a `.verified` stamp exists. `loadLibrary` itself is already covered by `tests/load_library_test.ts` through `resolveLib`, and this adds one case with a stub `open`.
  - AC 2: three tampered bundles (one signature byte flipped, the DSSE payload changed, the tlog `canonicalizedBody` changed) each give `LibraryNotFoundError` and leave nothing in the install dir, not even a `.part` file.
  - AC 3: the genuine bundle served with a one-byte-changed library gives `LibraryNotFoundError`, with the digest message on `cause`, and nothing is installed.
  - AC 4: `repository: "flowscripter/io-plugin-filesystem-native"` is refused, and so is the right repository with `workflow: "flowscripter/.github/.github/workflows/release-bun-executable.yml"`. The right repository with no `workflow` passes.
  - AC 5: a bundle 404, and a server that drops the bundle request, each give `LibraryNotFoundError`. The library URL is never requested, and no `.shasum` request is made.
  - AC 6: on a second `getLibPath` with the server stopped, the installed copy is returned without re-verifying it. If the stamp is touched, it is rehashed against `.shasum`. If the library is corrupted or `.shasum` deleted, the server is restarted and exactly one more bundle and library download happens.
  - AC 7: with the server stopped and the stamp changed, the installed copy is still returned.
  - AC 8: a subprocess fixture uses `Bun.plugin` to make `@sigstore/verify` and `@sigstore/bundle` throw when imported. `getLibPath` with `verifySha256` only, then with no verification, both succeed, and the files written match today's.
  - Option validation: a malformed `repository` or `workflow` throws before any request is made.
  - Both flags set: no `.shasum` request is made.
- **Before it's marked ready (agent, local, network):** a throwaway script in the worktree, not committed, runs `getLibPath` with `verifyProvenance` against the real `https://github.com/flowscripter/flowscripter-io-cli-hash-native/releases/download/v2.2.4` and `.../io-plugin-filesystem-native/releases/download/v1.5.4` for this machine's platform. Each loads. Each is then refused with the other repository's name. The results go in the PR body.
- **Blocked by:** none.

### WP2: `template-bun-rust-library` - turn verification on

- **Repo:** `flowscripter/template-bun-rust-library`
- **Changes:** bump `@flowscripter/bun-ffi-loader` to the WP1 release (`^1.5.0`) and update `bun.lock`. In `src/lib.ts`, add `verifyProvenance: { repository: "flowscripter/template-bun-rust-library", workflow: "flowscripter/.github/.github/workflows/release-bun-rust-library.yml" }` to the options and remove `verifySha256` (Decision B). `README.md` and `.claude/CLAUDE.md`: replace "sha256 verified" with the provenance wording. This repo is a template, so the README says to change `repository` when generating from it.
- **Covers:** AC 12.
- **Commit type:** `feat`. The release it cuts is the first attested release of this repo, and its `ffiLibBaseUri` points at that release.
- **Tests:** `tests/loader_options_test.ts` expects the new options object.
- **Blocked by:** WP1.

### WP3: `flowscripter-io-cli-hash-native` - turn verification on

- **Repo:** `flowscripter/flowscripter-io-cli-hash-native`
- **Changes:** bump the loader to `^1.5.0` and update `bun.lock`. In `buildLoaderOptions` in `src/loader-options.ts`, swap `verifySha256: true` for `verifyProvenance` with this repository and `release-bun-rust-library.yml`, and update the TSDoc. Update `README.md` and `.claude/CLAUDE.md`.
- **Covers:** AC 12.
- **Commit type:** `feat`.
- **Tests:** `tests/loader_options_test.ts` asserts `verifyProvenance` and that `verifySha256` is absent.
- **Blocked by:** WP1.

### WP4: `io-plugin-filesystem-native` - turn verification on

- **Repo:** `flowscripter/io-plugin-filesystem-native`
- **Changes:** bump the loader to `^1.5.0` and update `bun.lock`. In `loaderOptions` in `src/lib.ts`, swap `verifySha256: true` for `verifyProvenance` with this repository and `release-bun-rust-library.yml`, and update its comment. Update `README.md`, `README/development.md` (where it describes verification) and `.claude/CLAUDE.md`.
- **Covers:** AC 12.
- **Commit type:** `feat`.
- **Tests:** in `tests/lib.test.ts`, the test `verifies the installed and downloaded library` asserts `loaderOptions.verifyProvenance` and that `verifySha256` is absent.
- **Blocked by:** WP1.

### WP5: `io-plugin-mediainfo-native` - turn verification on

- **Repo:** `flowscripter/io-plugin-mediainfo-native`
- **Changes:** as WP2: bump the loader, set `verifyProvenance` in `src/lib.ts` for this repository and `release-bun-rust-library.yml`, and update `README.md` and `.claude/CLAUDE.md`.
- **Covers:** AC 12.
- **Commit type:** `feat`.
- **Tests:** `tests/loader_options_test.ts` expects the new options object.
- **Blocked by:** WP1. This repo has never released: `release-bun-rust-library` fails at "Authenticate with crates.io" (io-plugin-mediainfo-native#3, waiting on Nick to publish the crate once and add the trusted publisher, flowscripter/.github#207). The PR can merge first, and its `ffiLibBaseUri` stays at `v0.0.0`. AC 12 is met for this repo only once the first release succeeds, and that release will be attested. The verify stage checks it then.

## Acceptance Criteria Map

| AC     | Work packages                                                                                   |
| ------ | ----------------------------------------------------------------------------------------------- |
| 1      | WP1 (fixture test, plus a real-release check before ready); WP2 to WP5 in their released builds |
| 2 to 8 | WP1                                                                                             |
| 9      | WP1 (README)                                                                                    |
| 10     | WP1                                                                                             |
| 11     | WP1                                                                                             |
| 12     | WP2, WP3, WP4, WP5                                                                              |

Every criterion maps to at least one package.

## Cross-Repo Testing

There is no `next` channel. The shared release workflow releases from `main` only, and adding prerelease branches is a workflow change outside this spec. So:

- **WP1** is tested on its own, with offline fixtures in CI and the local real-release check above.
- **WP2 to WP5** start only after WP1 is released. Each PR bumps to the published `^1.5.0`, so CI tests the real package. Their tests stub the loader or load `target/release`, so no local override is needed. Before marking each one ready, the agent runs one local end-to-end check in its worktree with the published loader: a throwaway script calls `getLibPath` with the package's real `loaderOptions` but with `baseUri` and `version` pointed at that repo's latest attested release (hash-native v2.2.4, filesystem-native v1.5.4). For WP2 and WP5, which have no attested release yet, it uses hash-native's release with that repository name and expects a refusal. The result goes in the PR body.

## Cascade

After each release, the dependency bot or `[cascade-bump]` opens these bump PRs:

- WP1 `bun-ffi-loader` 1.5.0: its four dependents. These are WP2 to WP5 themselves, so there are no separate bump PRs.
- WP2 `template-bun-rust-library`: `example-cli-plugin` and `template-bun-executable` get a bump only, as `chore(deps)` (patch release).
- WP3 `flowscripter-io-cli-hash-native`: `flowscripter-io-cli` gets a bump only, as `chore(deps)`, and its released binary is the end product for this change.
- WP4 `io-plugin-filesystem-native`: `io-gateway-http` (dev dependency) gets a bump only, as `chore(deps)`.
- WP5 `io-plugin-mediainfo-native`: no dependents.

The change is resolved when `flowscripter-io-cli`, `example-cli-plugin` and `template-bun-executable` have released with the bumps, and `io-plugin-mediainfo-native` has its first attested release.

## Distillation

| Package | Durable files                                                                                                                                                           |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WP1     | `README.md` (Provenance Verification section, API links), `.claude/CLAUDE.md` (Library Lookup, root refresh), new `design/adr/0002-sigstore-provenance-verification.md` |
| WP2     | `README.md`, `.claude/CLAUDE.md`                                                                                                                                        |
| WP3     | `README.md`, `.claude/CLAUDE.md`                                                                                                                                        |
| WP4     | `README.md`, `README/development.md`, `.claude/CLAUDE.md`                                                                                                               |
| WP5     | `README.md`, `.claude/CLAUDE.md`                                                                                                                                        |

## Decisions Made Here

- **A. The digest is stored as `<lib>.shasum`.** The attested digest goes in the same file `verifySha256` writes, so an install made with either option is checked the same way, and switching between them doesn't force a download. A separate file would add a second code path and gain nothing.
- **B. Dependents drop `verifySha256` and pass `workflow`.** `verifyProvenance` implies the sha256 check, so keeping both is noise. Passing the reusable workflow path pins the signer to the org's release workflow, not just any workflow in the repo. The cost is that renaming that workflow needs a loader-options change in each repo, as rare an event as it is visible.
- **C. Tests use real bundles only.** The fixture is a real hash-native bundle plus tampered copies, with no locally signed test root. That keeps the bundled root the only root, and the tampered copies cover every refusal path.
- **D. There is no refresh workflow for the bundled root in this change.** The spec suggested one in its answer to question 1 but didn't make it a criterion, and it would be a workflow file that Nick has to push. Instead, the README and `.claude/CLAUDE.md` describe the manual refresh, and the risk is listed below. A follow-up issue can add the scheduled check if Nick wants it.

## Risks

- **Bundled root goes stale.** When Sigstore rotates Fulcio or Rekor keys or adds a log shard (Rekor v2), new bundles fail to verify until a `bun-ffi-loader` release ships a new `trusted_root.json` and the bump cascades. Downloads then fail closed, with `LibraryNotFoundError` naming the verification error. Installed copies keep working. Mitigation: Decision D, and a fast `fix:` release when it happens.
- **`@sigstore/verify` requires Node `^22.22.2 || ^24.15.0 || >=26`.** Bun isn't covered by that range, and the spec's probe ran on Bun 1.5.0. A Bun or sigstore upgrade could break it. WP1's CI tests run the real verifier under Bun, so the dependency bot's PRs catch this.
- **`io-plugin-mediainfo-native` can't release** until the crates.io trusted publisher is set up (WP5).
- **The `tsc` build has to emit the JSON.** If `tsc` doesn't copy `src/trusted_root.json` into `dist/`, the non-Bun export breaks. WP1 checks `dist/` after `bun run build`.

## Open Questions

None blocking.
