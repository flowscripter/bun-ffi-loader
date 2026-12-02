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

- `releaseDir` is opt-in for local development. With no `releaseDir`, nothing under the working directory is checked (CWE-427).
- A relative `releaseDir` is resolved to an absolute path before it is checked. Callers should pass an absolute path anchored to their own package, e.g. `path.join(import.meta.dir, "..", "target", "release")`.
