import os from "node:os";
import path from "node:path";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { suffix } from "bun:ffi";
import { LibraryNotFoundError } from "./errors.ts";
import {
  buildLocalLibName,
  buildRemoteLibName,
  buildRemoteUrl,
} from "./lib-name.ts";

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
  /**
   * Verify a download against the Sigstore provenance bundle `<asset>.sigstore.json` published next
   * to the release asset, before it is installed. The bundle must verify against Sigstore's
   * public-good trust root (bundled with this package, so no extra network access), be issued to
   * GitHub Actions, name `repository` (`owner/name`) as its source repository and, when `workflow`
   * (`owner/repo/.github/workflows/<file>.yml`) is set, be signed by that workflow at any ref. The
   * library's sha256 must be one of the attested subject digests. A missing or failing bundle
   * throws, with no fallback.
   *
   * The attested digest is stored as `<lib>.shasum`, so installed copies are checked offline as with
   * `verifySha256`, which this implies and which is then ignored. The embedded asset and the
   * `releaseDir` build are not verified.
   */
  verifyProvenance?: { repository: string; workflow?: string };
  /**
   * Version of the library the caller expects, usually the calling package's bundled
   * `package.json` version. When set, the library is installed to
   * `<installDir>/<libName>/<version>/` instead of `<installDir>/`, and after a download the
   * library's other version folders and any unversioned copy are removed (best effort).
   * {@link loadLibrary} also checks that an installed copy's exported `version()` returns it.
   */
  version?: string;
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
    if (
      path.basename(dir) === "node_modules" &&
      path.basename(holder) === "plugins"
    ) {
      return path.join(path.dirname(holder), "lib");
    }
  }
  return path.join(os.homedir(), ".flowscripter", "lib");
}

export const SHASUM_SUFFIX = ".shasum";
export const VERIFIED_SUFFIX = ".verified";
export const SIGSTORE_SUFFIX = ".sigstore.json";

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
    await writeAtomic(
      libPath + VERIFIED_SUFFIX,
      new Response(await statStamp(libPath)),
    );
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
    const expected = parseShasum(
      await Bun.file(libPath + SHASUM_SUFFIX).text(),
    );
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
    throw new Error(
      `HTTP ${response.status} ${response.statusText} for ${url}`,
    );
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

async function download(
  url: string,
  destination: string,
  verifySha256: boolean,
  verifyProvenance: LoadLibraryOptions["verifyProvenance"],
): Promise<void> {
  if (verifyProvenance !== undefined) {
    const bundle = await (await fetchOk(url + SIGSTORE_SUFFIX)).json();
    const { verifyBundle } = await import("./provenance.ts");
    const attested = verifyBundle(bundle, verifyProvenance);
    const response = await fetchOk(url);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeAtomic(destination, response, async (file) => {
      const actual = await sha256File(file);
      if (!attested.includes(actual)) {
        throw new Error(
          `sha256 ${actual} of ${url} is not an attested digest (${attested.join(", ")})`,
        );
      }
      await writeAtomic(
        destination + SHASUM_SUFFIX,
        new Response(`${actual}  ${path.basename(destination)}\n`),
      );
    });
    return;
  }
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
            throw new Error(
              `sha256 mismatch for ${url}: expected ${expected}, got ${actual}`,
            );
          }
          await writeAtomic(
            destination + SHASUM_SUFFIX,
            new Response(`${expected}  ${path.basename(destination)}\n`),
          );
        },
  );
}

const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const REPOSITORY_PATTERN = /^[0-9A-Za-z_.-]+\/[0-9A-Za-z_.-]+$/;
const WORKFLOW_PATTERN =
  /^[0-9A-Za-z_.-]+\/[0-9A-Za-z_.-]+\/\.github\/workflows\/[0-9A-Za-z_.-]+\.ya?ml$/;

/**
 * Removes the library's other version folders and its unversioned copy from the install directory.
 * Best effort: anything that can't be removed now (for example a DLL still loaded by another
 * process) is left for a later install.
 */
async function removeOtherCopies(
  installDir: string,
  libName: string,
  version: string,
  fullLibName: string,
): Promise<void> {
  const libDir = path.join(installDir, libName);
  const versions = await readdir(libDir).catch(() => [] as string[]);
  const targets = [
    ...versions
      .filter((entry) => entry !== version)
      .map((entry) => path.join(libDir, entry)),
    ...["", SHASUM_SUFFIX, VERIFIED_SUFFIX].map((s) =>
      path.join(installDir, fullLibName + s),
    ),
  ];
  await Promise.all(
    targets.map((target) =>
      rm(target, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
}

/** The resolved library file, and whether it is the copy in the install directory. */
export interface ResolvedLib {
  path: string;
  installed: boolean;
}

/** {@link getLibPath}, also reporting whether the result is the installed copy. */
export async function resolveLib(
  libName: string,
  options: LoadLibraryOptions = {},
): Promise<ResolvedLib> {
  const verifySha256 = options.verifySha256 ?? false;
  const { version, verifyProvenance } = options;
  if (version !== undefined && !VERSION_PATTERN.test(version)) {
    throw new Error(
      `Invalid version "${version}" for native library "${libName}"`,
    );
  }
  if (verifyProvenance !== undefined) {
    const { repository, workflow } = verifyProvenance;
    if (!REPOSITORY_PATTERN.test(repository)) {
      throw new Error(
        `Invalid verifyProvenance.repository "${repository}" for native library "${libName}": expected owner/name`,
      );
    }
    if (workflow !== undefined && !WORKFLOW_PATTERN.test(workflow)) {
      throw new Error(
        `Invalid verifyProvenance.workflow "${workflow}" for native library "${libName}": expected owner/repo/.github/workflows/<file>.yml`,
      );
    }
  }
  const verifyDigest = verifySha256 || verifyProvenance !== undefined;
  const fullLibName = buildLocalLibName(libName, suffix);
  const installDir = resolveInstallDir(options);
  const installedLibPath =
    version === undefined
      ? path.join(installDir, fullLibName)
      : path.join(installDir, libName, version, fullLibName);
  const candidates = [
    options.embedded,
    options.releaseDir == null
      ? undefined
      : path.join(path.resolve(options.releaseDir), fullLibName),
  ].filter((candidate): candidate is string => candidate !== undefined);

  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) {
      return { path: candidate, installed: false };
    }
  }

  candidates.push(installedLibPath);
  let installedError: Error | undefined;
  if (await Bun.file(installedLibPath).exists()) {
    if (!verifyDigest || (await isValid(installedLibPath))) {
      return { path: installedLibPath, installed: true };
    }
    installedError = new Error(
      `${installedLibPath} failed sha256 verification`,
    );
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
    await download(
      remotePath,
      installedLibPath,
      verifySha256,
      verifyProvenance,
    );
    if (verifyDigest) {
      await writeStamp(installedLibPath);
    }
  } catch (cause) {
    throw new LibraryNotFoundError(libName, candidates, { cause });
  }
  if (version !== undefined) {
    await removeOtherCopies(installDir, libName, version, fullLibName);
  }
  return { path: installedLibPath, installed: true };
}

/**
 * Locates the native library, trying in order: the embedded asset, a local release build (only
 * when `releaseDir` is set), the installed copy and finally a download into the install directory.
 * With `verifySha256`, the installed copy is used only if it matches its stored `.shasum` (hashed
 * once, then trusted while its `.verified` stat stamp matches), and a download is checked against
 * the published `.shasum` before it is installed. With `verifyProvenance`, a download is checked
 * against its Sigstore bundle instead, and the attested digest is stored as its `.shasum`. With `version`, the installed copy lives in
 * `<installDir>/<libName>/<version>/`, and a download removes the library's other installed copies.
 *
 * @throws LibraryNotFoundError naming every candidate tried if the library cannot be found.
 */
export async function getLibPath(
  libName: string,
  options: LoadLibraryOptions = {},
): Promise<string> {
  return (await resolveLib(libName, options)).path;
}
