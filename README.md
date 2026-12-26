# bun-ffi-loader

[![version](https://raw.githubusercontent.com/flowscripter/bun-ffi-loader/badges/version.svg)](https://github.com/flowscripter/bun-ffi-loader/releases)
[![build](https://github.com/flowscripter/bun-ffi-loader/actions/workflows/release-bun-library.yml/badge.svg?branch=main)](https://github.com/flowscripter/bun-ffi-loader/actions/workflows/release-bun-library.yml?query=branch%3Amain+is%3Asuccess)
[![coverage](https://raw.githubusercontent.com/flowscripter/bun-ffi-loader/badges/coverage.svg)](https://github.com/flowscripter/bun-ffi-loader/blob/badges/coverage.md)
[![docs](https://raw.githubusercontent.com/flowscripter/bun-ffi-loader/badges/docs.svg)](https://flowscripter.github.io/bun-ffi-loader/index.html)
[![license](https://raw.githubusercontent.com/flowscripter/bun-ffi-loader/badges/license.svg)](https://github.com/flowscripter/bun-ffi-loader/blob/main/LICENSE)

> Resolve, download and load native libraries via Bun FFI

## Bun Module Usage

Add the module:

`bun add @flowscripter/bun-ffi-loader`

Load a native library and call it:

```typescript
import { FFIType } from "bun:ffi";
import { loadLibrary } from "@flowscripter/bun-ffi-loader";
import embedded from "./libmylib.so" with { type: "file" }; // optional, for `bun build --compile`

const { symbols, close } = await loadLibrary(
  "mylib",
  { add: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } },
  {
    embedded,
    baseUri: "https://github.com/acme/mylib/releases/download/v1.0.0",
  },
);

symbols.add(2, 2); // 4
close();
```

Only locate the library without opening it:

```typescript
import { getLibPath } from "@flowscripter/bun-ffi-loader";

const path = await getLibPath("mylib", {
  baseUri: "https://example.com/releases/v1.0.0",
});
```

## Development

Install dependencies:

`bun install`

Build (produces `dist/` for Node.js and TypeScript consumers; Bun uses raw source directly):

`bun run build`

Test:

`bun test`

Format:

`bun fmt`

Format check:

`bun fmt --check`

Lint (warnings fail the check):

`bun lint --max-warnings=0 index.ts src/ tests/`

Formatting and linting use Bun's built-in `bun fmt` and `bun lint` with their default style and rules. Lint warnings fail the check, as they do in CI.

Generate HTML API Documentation:

`bunx typedoc index.ts`

## Documentation

### Library Resolution

`getLibPath(libName, options)` and `loadLibrary(libName, symbols, options)` look for the library file in this order and use the first hit:

1. `options.embedded`: an embedded asset path (from `import x from "./lib.so" with { type: "file" }`), so compiled hosts need no download
2. a local release build in `options.releaseDir`, only when it is set to a path: this is opt-in for local development, and a relative path is resolved to an absolute one first. `null` or leaving it unset skips this step, so a caller can decide itself whether to pass a dev build path. The working directory is never searched otherwise
3. the installed copy in the install directory (see [Install Directory](#install-directory))
4. a download from `options.baseUri` into the install directory (skipped if `baseUri` is not set)

The local file name is `lib<name>.so`, `lib<name>.dylib` or `<name>.dll`, based on the platform suffix reported by `bun:ffi`. The remote file name is `<arch>.so` on Linux, `<name>.<arch>.dll` on Windows and `lib<name>.dylib` on macOS, appended to `baseUri`.

Downloads are written to a temporary file and renamed into place, so a failed download never leaves a partial library behind. If no candidate exists, a [`LibraryNotFoundError`](https://flowscripter.github.io/bun-ffi-loader/classes/LibraryNotFoundError.html) is thrown listing every candidate tried (`candidates`), with the download error as `cause`.

### Install Directory

The install directory is chosen by `resolveInstallDir(options)`, which [`getLibPath`](https://flowscripter.github.io/bun-ffi-loader/functions/getLibPath.html) and [`loadLibrary`](https://flowscripter.github.io/bun-ffi-loader/variables/loadLibrary.html) use:

1. `options.installDir`, if set
2. `<root>/lib`, when `options.moduleDir` is inside a package installed under `<root>/plugins/node_modules/` (scoped or not)
3. `~/.flowscripter/lib` otherwise

Pass `moduleDir: import.meta.dir` from a package that a CLI installs as a plugin. A CLI that installs plugins into `~/.mycli/plugins/node_modules` then gets its libraries in `~/.mycli/lib`, and each CLI keeps its own copies. Only the path is inspected. A checkout, a package in a project's own `node_modules`, a package nested inside another package's `node_modules`, and code compiled with `bun build --compile` (where `import.meta.dir` is the virtual `/$bunfs/root`) all use `~/.flowscripter/lib`. Code compiled into a host binary should be given `installDir` by the host, which can compute it with `resolveInstallDir({ moduleDir: <plugins node_modules path> })`.

```typescript
await loadLibrary("mylib", symbols, {
  baseUri: "https://github.com/acme/mylib/releases/download/v1.0.0",
  moduleDir: import.meta.dir,
});
```

### Versioned Installs

Set `options.version` (usually the calling package's bundled `package.json` version) to keep each library version in its own folder:

- The installed copy is `<install dir>/<libName>/<version>/<file>` instead of `<install dir>/<file>`, so upgrading a package downloads its own release's library even when an older copy is installed.
- After a download, the library's other version folders and any copy at the unversioned path (with its `.shasum` and `.verified` files) are removed. This is best effort: anything that can't be removed now, such as a DLL another process still has loaded on Windows, is left for a later install, and cleanup errors never fail the load. Other libraries in the install directory are never touched.
- [`loadLibrary`](https://flowscripter.github.io/bun-ffi-loader/variables/loadLibrary.html) calls the installed copy's exported `version()` symbol and throws an error naming both versions if it doesn't match. `version()` takes no arguments and returns a pointer to a static NUL-terminated string (in Rust, `concat!(env!("CARGO_PKG_VERSION"), "\0").as_ptr()`). The embedded asset and the release build are not checked.
- `version` must be a plain folder name (letters, digits, `.`, `+`, `_`, `-`), otherwise an error is thrown.

Without `version`, nothing changes.

```typescript
import packageJson from "../package.json";

await loadLibrary("mylib", symbols, {
  baseUri: `https://github.com/acme/mylib/releases/download/v${packageJson.version}`,
  moduleDir: import.meta.dir,
  version: packageJson.version,
});
```

### Sha256 Verification

Set `options.verifySha256: true` to verify the library against the sha256 digest in the `<asset>.shasum` file published next to the release asset (`sha256sum` format, `<digest>  <name>`). It is off by default.

- A download fetches `<asset>.shasum` first, checks the downloaded library against it before renaming it into place, and stores the digest beside it as `<installed name>.shasum`.
- An installed copy is used only if it matches its stored `.shasum`. A mismatch or a missing `.shasum` downloads it again once, and if that download fails verification a [`LibraryNotFoundError`](https://flowscripter.github.io/bun-ffi-loader/classes/LibraryNotFoundError.html) is thrown. An unverified file is never returned.
- After a successful check, the installed copy's size, mtime (ns) and inode are written to a `<installed name>.verified` stamp. Later starts only `stat` the library and compare it with the stamp, and hash it again only when the stamp is missing or anything differs (then the stamp is rewritten, or the library is downloaded again once on a mismatch). This catches re-installs, partial writes, corruption and replaced files at the cost of one `stat` per start. It does not stop a deliberate attacker who rewrites the file and restores its mtime; anyone who can write the install directory can also edit the `.shasum` and the stamp.
- A missing or malformed published `.shasum` throws without downloading the library.
- The embedded asset and the release build are not verified.

```typescript
await loadLibrary("mylib", symbols, {
  baseUri: "https://github.com/acme/mylib/releases/download/v1.0.0",
  verifySha256: true,
});
```

### Provenance Verification

Set `options.verifyProvenance` to verify a download against the Sigstore provenance bundle `<asset>.sigstore.json` that the release workflow publishes next to each binary asset. It is off by default.

```typescript
await loadLibrary("mylib", symbols, {
  baseUri: "https://github.com/acme/mylib/releases/download/v1.0.0",
  verifyProvenance: {
    repository: "acme/mylib",
    workflow: "acme/mylib/.github/workflows/release.yml",
  },
});
```

A download fetches the bundle first, then the library, and installs it only when all of these hold:

- The bundle's signature, certificate chain and transparency log entry verify against Sigstore's public-good trust root, which ships with this package as `src/trusted_root.json`.
- The certificate was issued to GitHub Actions (`https://token.actions.githubusercontent.com`) and its Source Repository URI is `https://github.com/<repository>`.
- When `workflow` is set, its Build Signer URI without the `@<ref>` is `https://github.com/<workflow>`. For flowscripter repos the signer is the reusable release workflow, so they pass `flowscripter/.github/.github/workflows/<file>.yml`, not their own workflow.
- The library's sha256 is one of the digests the in-toto statement attests.

Anything else, including a missing bundle or a failed fetch, throws a [`LibraryNotFoundError`](https://flowscripter.github.io/bun-ffi-loader/classes/LibraryNotFoundError.html) with the reason as `cause` and installs nothing. There is no fallback to `.shasum`.

The attested digest is stored as `<installed name>.shasum`, so installed copies are checked exactly as in [Sha256 Verification](#sha256-verification): offline, and only rehashed when the `.verified` stamp differs. `verifyProvenance` implies that check, and `verifySha256` is ignored when both are set. Verification needs no network access beyond `baseUri`, and only on download. The verifier (`@sigstore/verify`) is loaded only when the option is set.

Not checked:

- The embedded asset and the release build.
- The release tag. The release workflows run on `main` and create the tag during the run, so the certificate's ref is `refs/heads/main`.
- Downgrades to an older, validly signed release. Use `version` (see [Versioned Installs](#versioned-installs)), whose `version()` check refuses a library from another release.
- Attestations from GitHub's private Sigstore instance (private repositories).
- `.shasum` files, which aren't attested.

The bundled trust root comes from `targets/trusted_root.json` in [sigstore/root-signing](https://github.com/sigstore/root-signing) at commit `92988b212293232e4821a54d5dcf89029d80ad4b`. When Sigstore rotates a Fulcio or Rekor key or adds a log, new bundles fail to verify until this package ships a refreshed root. Installed copies keep working.

### Handle Caching

[`loadLibrary`](https://flowscripter.github.io/bun-ffi-loader/variables/loadLibrary.html) returns the `Library` from `bun:ffi` with typed `symbols` and a `close()` function. One handle is held per `libName` for the process, and later calls return it regardless of the `symbols` or `options` passed. Concurrent calls share a single open. A failed resolve, download or open is not cached, so a retry works. Calling `close()` removes the handle from the cache so a later [`loadLibrary`](https://flowscripter.github.io/bun-ffi-loader/variables/loadLibrary.html) reopens the library, and a repeated `close()` is a no-op.

### API

Link to auto-generated API docs:

[API Documentation](https://flowscripter.github.io/bun-ffi-loader/index.html)

## Design Records

- [Architecture decision records](design/adr/) for decisions specific to this repo
- [Change specs and plans](design/changes/) from the agentic development workflow

## License

MIT © Flowscripter
