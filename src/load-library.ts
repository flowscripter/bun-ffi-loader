import { dlopen, type FFIFunction, FFIType, type Library } from "bun:ffi";
import { type LoadLibraryOptions, resolveLib } from "./lib-path.ts";

type Open = <S extends Record<string, FFIFunction>>(
  path: string,
  symbols: S,
) => Library<S>;

const versionSymbol = {
  version: { args: [], returns: FFIType.cstring },
} satisfies Record<string, FFIFunction>;

/** Opens the library, checking an installed copy's `version()` when a version is expected. */
async function openChecked<S extends Record<string, FFIFunction>>(
  open: Open,
  libName: string,
  symbols: S,
  options: LoadLibraryOptions | undefined,
): Promise<Library<S>> {
  const resolved = await resolveLib(libName, options);
  const expected = options?.version;
  if (expected === undefined || !resolved.installed) {
    return open(resolved.path, symbols);
  }
  const lib = open(resolved.path, { ...symbols, ...versionSymbol });
  const actual = String((lib.symbols.version as () => unknown)());
  if (actual !== expected) {
    lib.close();
    throw new Error(
      `Native library "${libName}" at ${resolved.path} reports version ${actual}, expected ${expected}`,
    );
  }
  return lib as unknown as Library<S>;
}

export function createLoadLibrary(open: Open) {
  const cache = new Map<string, Promise<unknown>>();

  return function loadLibrary<S extends Record<string, FFIFunction>>(
    libName: string,
    symbols: S,
    options?: LoadLibraryOptions,
  ): Promise<Library<S>> {
    const cached = cache.get(libName);
    if (cached) {
      return cached as Promise<Library<S>>;
    }
    const pending = (async () => {
      const lib = await openChecked(open, libName, symbols, options);
      return {
        symbols: lib.symbols,
        close() {
          if (cache.get(libName) === pending) {
            cache.delete(libName);
            lib.close();
          }
        },
      };
    })();
    cache.set(libName, pending);
    pending.catch(() => {
      if (cache.get(libName) === pending) {
        cache.delete(libName);
      }
    });
    return pending;
  };
}

/**
 * Resolves (see {@link getLibPath}) and opens a native library. One handle is held per `libName`
 * for the process; later calls return it regardless of `symbols` or `options`. Failures are not cached.
 * Calling `close()` on the handle removes it from the cache so a later call reopens the library.
 * With `options.version` set, an installed copy (not an embedded asset or a release build) must
 * export `version()` returning a NUL-terminated string equal to it, or the load throws.
 */
export const loadLibrary = createLoadLibrary(dlopen);
