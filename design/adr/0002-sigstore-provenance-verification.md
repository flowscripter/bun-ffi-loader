# 0002: Sigstore Provenance Verification

- **Status:** Proposed
- **Date:** 2026-12-26

## Context

flowscripter/bun-ffi-loader#33 adds `verifyProvenance`, which checks a downloaded native library against the Sigstore bundle its release publishes. The spec and plan in `design/changes/0001-verify-sigstore-provenance/` chose the trust root, option shape and storage. This records those choices and the ones made while implementing.

## Decision

- The trust root is Sigstore's public-good `trusted_root.json`, bundled as `src/trusted_root.json`. There is no TUF client, so verification needs no network and adds no HTTP stack.
- `@sigstore/verify`, `@sigstore/bundle` and `@sigstore/protobuf-specs` are runtime dependencies. `@sigstore/protobuf-specs` is listed directly because `TrustedRoot.fromJSON` is needed to build the trust material. `src/provenance.ts` is loaded with a dynamic `import()` only when `verifyProvenance` is set.
- The policy is `{ repository: string; workflow?: string }`. The issuer is fixed to GitHub Actions. `repository` is compared with the Source Repository URI, and `workflow` with the Build Signer URI without its `@ref`. The extensions are read from the verified signer's identity.
- The attested digest is stored as `<lib>.shasum`, the same file `verifySha256` writes, so installed copies are checked by the same code and switching between the options doesn't force a download.
- The bundle isn't bound to the release tag, because the release workflows sign from `refs/heads/main`.

## Consequences

- A Sigstore key rotation or new log breaks new downloads until a release ships a refreshed root and callers bump it. Installed copies keep working.
- Callers that don't set the option load no Sigstore code.
- Anyone who can write the install directory can still replace the library and its `.shasum`, as with `verifySha256`.
