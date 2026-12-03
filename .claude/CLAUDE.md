# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`@flowscripter/bun-ffi-loader` - resolves, downloads and loads native libraries via Bun FFI (`getLibPath`, `loadLibrary`).

## Commands

```bash
bun install
bun test
bunx tsc --noEmit
bunx oxlint index.ts src/ tests/
bunx oxfmt --check
```

## Library Lookup

`getLibPath` (`src/lib-path.ts`) tries, in order: `embedded`, `releaseDir`, the install dir (`~/.flowscripter/lib` by default), then a download from `baseUri`.

- `releaseDir` is opt-in for local development. With no `releaseDir` (or `releaseDir: null`), nothing under the working directory is checked (CWE-427).
- A relative `releaseDir` is resolved to an absolute path before it is checked. Callers should pass an absolute path anchored to their own package, e.g. `path.join(import.meta.dir, "..", "target", "release")`.
- `verifySha256: true` (off by default) checks downloaded and installed copies against `<asset>.shasum` published next to the release asset; the digest is stored beside the installed copy as `<lib>.shasum`. An installed copy that fails (or has no `.shasum`) is downloaded again once; a download that fails throws `LibraryNotFoundError`. After a successful hash (installed or downloaded), the file's `<size> <mtimeNs> <ino>` is written to `<lib>.verified`; later starts compare `stat` with it and rehash only when it is missing or differs. Stamp writes are best effort (a failure only costs a rehash). The stamp does not stop an attacker who restores mtime, by design (Nick chose this over hashing every start, #23). Embedded and release-dir copies are not verified. Downloads, `.shasum` and `.verified` writes go through `writeAtomic` (temp file plus rename).
