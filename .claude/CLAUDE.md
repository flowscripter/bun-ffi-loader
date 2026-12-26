# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`@flowscripter/bun-ffi-loader` - resolves, downloads and loads native libraries via Bun FFI (`getLibPath`, `loadLibrary`).

## Commands

```bash
bun install
bun test
bunx tsc --noEmit
bun fmt
bun fmt --check
bun lint --max-warnings=0 index.ts src/ tests/
```

## Library Lookup

`getLibPath` (`src/lib-path.ts`) tries, in order: `embedded`, `releaseDir`, the install dir (`~/.flowscripter/lib` by default), then a download from `baseUri`.

- `releaseDir` is opt-in for local development. With no `releaseDir` (or `releaseDir: null`), nothing under the working directory is checked (CWE-427).
- A relative `releaseDir` is resolved to an absolute path before it is checked. Callers should pass an absolute path anchored to their own package, e.g. `path.join(import.meta.dir, "..", "target", "release")`.
- `verifySha256: true` (off by default) checks downloaded and installed copies against `<asset>.shasum` published next to the release asset; the digest is stored beside the installed copy as `<lib>.shasum`. An installed copy that fails (or has no `.shasum`) is downloaded again once; a download that fails throws `LibraryNotFoundError`. After a successful hash (installed or downloaded), the file's `<size> <mtimeNs> <ino>` is written to `<lib>.verified`; later starts compare `stat` with it and rehash only when it is missing or differs. Stamp writes are best effort (a failure only costs a rehash). The stamp does not stop an attacker who restores mtime, by design (Nick chose this over hashing every start, #23). Embedded and release-dir copies are not verified. Downloads, `.shasum` and `.verified` writes go through `writeAtomic` (temp file plus rename).
- `verifyProvenance: { repository, workflow? }` (opt-in, `src/provenance.ts`, loaded with a dynamic `import()` only when set) fetches `<asset>.sigstore.json` before the library and verifies it with `@sigstore/verify` against the bundled public-good root `src/trusted_root.json` (no TUF, no network beyond `baseUri`). It then checks issuer, Source Repository URI (OID ...57264.1.12) and, if set, Build Signer URI without `@ref` (OID ...1.9), and that the library's sha256 is an attested subject digest. The digest is stored as `<lib>.shasum`, so installed copies go through the same `isValid` path as `verifySha256` (implied, and ignored when both are set). `resolveLib` validates the option shape before any lookup. Tests use the real hash-native v2.2.4 x64.dll bundle in `tests/fixtures/provenance/` plus tampered copies made in the test. See `design/adr/0002-sigstore-provenance-verification.md`.
- Refreshing the trust root: copy `targets/trusted_root.json` from `sigstore/root-signing` `main` to `src/trusted_root.json`, update the commit in README's Provenance Verification section, run the tests, and release as `fix:`.
- `version` (opt-in) moves the installed copy to `<installDir>/<libName>/<version>/`. After a download (only then), `removeOtherCopies` deletes the library's other version folders and the unversioned file plus its `.shasum`/`.verified`, best effort. `version` must match `VERSION_PATTERN` (single folder name). `loadLibrary` (via `resolveLib`, which reports `installed`) opens an installed copy with an extra `version` symbol (`FFIType.cstring`, static NUL-terminated string) and throws on mismatch; embedded and release-dir copies are not checked. See `design/adr/0001-versioned-install-and-version-symbol.md`.

## README API Links

Exported symbol names in `README.md` prose link to the typedoc pages. After `bunx typedoc index.ts`, run `python3 -I ~/projects/flowscripter/.github/actions/api-doc-links/api_doc_links.py --fix` from the repo root (see the API Doc Links section of the `.github` README).
