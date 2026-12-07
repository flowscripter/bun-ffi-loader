import os from "node:os";
import path from "node:path";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { suffix } from "bun:ffi";
import { LibraryNotFoundError } from "./errors.ts";
import { buildLocalLibName, buildRemoteLibName, buildRemoteUrl } from "./lib-name.ts";

export interface LoadLibraryOptions {
  /** Release asset base URL used to download the library if it is not found locally. */
  baseUri?: string;
  /** Path of an embedded asset (e.g. from `import x from "./lib.so" with { type: "file" }`). */
  embedded?: string;
  /** Directory of installed libraries. Default: see {@link resolveInstallDir}. */
  installDir?: string;
  /**
   * Directory of the calling module, usually `import.meta.dir`. When the module is inside a package
   * installed under `<root>/plugins/node_modules/`, the default install directory is `<root>/lib`.
   * Ignored when `installDir` is set.
   */
  moduleDir?: string;
  /**
   * Directory of a local release build, for local development. Only searched when set to a
   * string, and a relative path is resolved to an absolute one first. `null` or `undefined` skips it.
   */
  releaseDir?: string | null;
  /**
   * Verify the installed and downloaded copies against the sha256 digest in the `<asset>.shasum`
   * file published next to the release asset. An installed copy is hashed once and then trusted
   * while its size, mtime and inode match the `<lib>.verified` stamp. An installed copy that fails
   * verification is downloaded again once, and a download that fails verification throws.
   * Default: `false`.
   */
  verifySha256?: boolean;
}

/**
 * The install directory for the given options: `installDir` if set, otherwise `<root>/lib` when
 * `moduleDir` is inside a package installed under `<root>/plugins/node_modules/`, otherwise
 * `~/.flowscripter/lib`. Only the path is inspected, nothing is read from disk.
 */
export function resolveInstallDir(
  options: Pick<LoadLibraryOptions, "installDir" | "moduleDir"> = {},
): string {
  if (options.installDir !== undefined) {
    return options.installDir;
  }
  if (options.moduleDir !== undefined) {
    let dir = path.resolve(options.moduleDir);
    while (path.basename(dir) !== "node_modules") {
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
    const holder = path.dirname(dir);
    if (path.basename(dir) === "node_modules" && path.basename(holder) === "plugins") {
      return path.join(path.dirname(holder), "lib");
    }
  }
  return path.join(os.homedir(), ".flowscripter", "lib");
}

export const SHASUM_SUFFIX = ".shasum";
export const VERIFIED_SUFFIX = ".verified";

/** Extracts the hex sha256 digest from `sha256sum` style content (`<digest>  <name>`). */
export function parseShasum(content: string): string {
  const digest = content.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error("Invalid shasum content: expected a hex sha256 digest");
  }
  return digest;
}

export async function sha256File(filePath: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(await Bun.file(filePath).bytes());
  return hasher.digest("hex");
}

/** The `<size> <mtime ns> <inode>` line recorded in the `.verified` stamp. */
async function statStamp(libPath: string): Promise<string> {
  const stats = await stat(libPath, { bigint: true });
  return `${stats.size} ${stats.mtimeNs} ${stats.ino}\n`;
}

/** Records the file's stat in its `.verified` stamp. Best effort: a failed write only costs a rehash. */
async function writeStamp(libPath: string): Promise<void> {
  try {
    await writeAtomic(libPath + VERIFIED_SUFFIX, new Response(await statStamp(libPath)));
  } catch {
    // The next start hashes the file again.
  }
}

/**
 * True if the file matches the digest in its sibling `.shasum` file. The hash is skipped while the
 * file's stat matches its `.verified` stamp, and the stamp is rewritten after a successful hash.
 */
async function isValid(libPath: string): Promise<boolean> {
  try {
    const stamp = await Bun.file(libPath + VERIFIED_SUFFIX)
      .text()
      .catch(() => undefined);
    if (stamp !== undefined && stamp === (await statStamp(libPath))) {
      return true;
    }
    const expected = parseShasum(await Bun.file(libPath + SHASUM_SUFFIX).text());
    if ((await sha256File(libPath)) !== expected) {
      return false;
    }
  } catch {
    return false;
  }
  await writeStamp(libPath);
  return true;
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
  }
  return response;
}

/** Writes to a temporary file, runs `check` on it, then renames it into place. */
async function writeAtomic(
  destination: string,
  data: Response,
  check?: (file: string) => Promise<void>,
): Promise<void> {
  const partial = `${destination}.${process.pid}.${crypto.randomUUID()}.part`;
  try {
    await Bun.write(partial, data);
    await check?.(partial);
    await rename(partial, destination);
  } catch (e) {
    await rm(partial, { force: true });
    throw e;
  }
}

async function download(url: string, destination: string, verifySha256: boolean): Promise<void> {
  const expected = verifySha256
    ? parseShasum(await (await fetchOk(url + SHASUM_SUFFIX)).text())
    : undefined;
  const response = await fetchOk(url);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeAtomic(
    destination,
    response,
    expected === undefined
      ? undefined
      : async (file) => {
          const actual = await sha256File(file);
          if (actual !== expected) {
            throw new Error(`sha256 mismatch for ${url}: expected ${expected}, got ${actual}`);
          }
          await writeAtomic(
            destination + SHASUM_SUFFIX,
            new Response(`${expected}  ${path.basename(destination)}\n`),
          );
        },
  );
}

/**
 * Locates the native library, trying in order: the embedded asset, a local release build (only
 * when `releaseDir` is set), the installed copy and finally a download into the install directory.
 * With `verifySha256`, the installed copy is used only if it matches its stored `.shasum` (hashed
 * once, then trusted while its `.verified` stat stamp matches), and a download is checked against
 * the published `.shasum` before it is installed.
 *
 * @throws LibraryNotFoundError naming every candidate tried if the library cannot be found.
 */
export async function getLibPath(
  libName: string,
  options: LoadLibraryOptions = {},
): Promise<string> {
  const verifySha256 = options.verifySha256 ?? false;
  const fullLibName = buildLocalLibName(libName, suffix);
  const installedLibPath = path.join(resolveInstallDir(options), fullLibName);
  const candidates = [
    options.embedded,
    options.releaseDir == null
      ? undefined
      : path.join(path.resolve(options.releaseDir), fullLibName),
  ].filter((candidate): candidate is string => candidate !== undefined);

  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) {
      return candidate;
    }
  }

  candidates.push(installedLibPath);
  let installedError: Error | undefined;
  if (await Bun.file(installedLibPath).exists()) {
    if (!verifySha256 || (await isValid(installedLibPath))) {
      return installedLibPath;
    }
    installedError = new Error(`${installedLibPath} failed sha256 verification`);
  }

  if (options.baseUri === undefined) {
    throw new LibraryNotFoundError(
      libName,
      candidates,
      installedError && { cause: installedError },
    );
  }

  const remotePath = buildRemoteUrl(
    options.baseUri,
    buildRemoteLibName(libName, suffix, process.arch),
  );
  candidates.push(remotePath);
  try {
    await download(remotePath, installedLibPath, verifySha256);
    if (verifySha256) {
      await writeStamp(installedLibPath);
    }
  } catch (cause) {
    throw new LibraryNotFoundError(libName, candidates, { cause });
  }
  return installedLibPath;
}
