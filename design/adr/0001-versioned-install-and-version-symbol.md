# 0001: Versioned Install Folders and the version() Symbol

- **Status:** Proposed
- **Date:** 2026-12-09

## Context

flowscripter/.github#129 adds a `version` option so each library version installs to its own folder, old copies are removed, and an installed copy is checked against the expected version through an exported `version()` symbol. The issue does not say how `version()` returns its value, when cleanup runs, or what a `version` value may contain.

## Decision

- `version()` takes no arguments and returns a pointer to a static, NUL-terminated UTF-8 string that the library owns (Rust: `concat!(env!("CARGO_PKG_VERSION"), "\0").as_ptr()`). The loader reads it as `FFIType.cstring` and never frees it.
- Cleanup of other version folders and the unversioned copy (with its `.shasum` and `.verified` files) runs only after a download into the versioned folder, not on every load.
- `version` must match `^[0-9A-Za-z][0-9A-Za-z.+_-]*$`, so it is always a single folder name inside `<installDir>/<libName>/`.
- The check happens in `loadLibrary` only. `getLibPath` never opens the library.

## Consequences

- A start that uses an already-installed version costs no directory listing. A folder that couldn't be removed (for example a DLL loaded by another process on Windows) stays until the next version is downloaded.
- Libraries need no allocator or free function to report their version.
- Two processes using different versions of one library in the same install directory remove each other's copies on download, and the next start of the other downloads its own again.
