import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { suffix } from "bun:ffi";
import {
  getLibPath,
  LibraryNotFoundError,
  resolveInstallDir,
} from "../index.ts";
import { buildLocalLibName, buildRemoteLibName } from "../src/lib-name.ts";

const libName = "ffi_loader_test";
const localName = buildLocalLibName(libName, suffix);
const remoteName = buildRemoteLibName(libName, suffix, process.arch);

let dir: string;
let embedded: string;
let releaseDir: string;
let installDir: string;
let requests: string[];
let server: ReturnType<typeof Bun.serve>;
let baseUri: string;
let shasums: Map<string, string>;

const sha256 = (data: string) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");
const remoteDigest = sha256("remote");

beforeAll(() => {
  requests = [];
  shasums = new Map();
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (!pathname.startsWith("/releases/"))
        return new Response("nope", { status: 404 });
      const name = pathname.slice("/releases/".length);
      requests.push(name);
      if (name.endsWith(".shasum")) {
        const content = shasums.get(name);
        return content === undefined
          ? new Response("nope", { status: 404 })
          : new Response(content);
      }
      return new Response("remote");
    },
  });
  baseUri = `http://localhost:${server.port}/releases`;
});

afterAll(() => server.stop(true));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ffi-loader-"));
  embedded = path.join(dir, "embedded.bin");
  releaseDir = path.join(dir, "release");
  installDir = path.join(dir, "install");
  requests.length = 0;
  shasums.clear();
});

afterEach(() => rm(dir, { recursive: true, force: true }));

async function place(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await Bun.write(file, "x");
}

describe("getLibPath", () => {
  test("prefers the embedded asset", async () => {
    await place(embedded);
    await place(path.join(releaseDir, localName));
    await place(path.join(installDir, localName));
    expect(
      await getLibPath(libName, { embedded, releaseDir, installDir, baseUri }),
    ).toBe(embedded);
  });

  test("falls through a missing embedded asset to the release build", async () => {
    const built = path.join(releaseDir, localName);
    await place(built);
    await place(path.join(installDir, localName));
    expect(
      await getLibPath(libName, { embedded, releaseDir, installDir, baseUri }),
    ).toBe(built);
  });

  test("falls back to the installed copy without downloading", async () => {
    const installed = path.join(installDir, localName);
    await place(installed);
    expect(await getLibPath(libName, { releaseDir, installDir, baseUri })).toBe(
      installed,
    );
    expect(requests).toEqual([]);
  });

  test("downloads into the install dir as a last resort", async () => {
    const installed = path.join(installDir, localName);
    expect(await getLibPath(libName, { releaseDir, installDir, baseUri })).toBe(
      installed,
    );
    expect(await Bun.file(installed).text()).toBe("remote");
    expect(requests).toEqual([remoteName]);
    expect(await readdir(installDir)).toEqual([localName]);
  });

  test("throws naming the candidates when there is no baseUri", async () => {
    const error = await getLibPath(libName, {
      embedded,
      releaseDir,
      installDir,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.libName).toBe(libName);
    expect(error.candidates).toEqual([
      embedded,
      path.join(releaseDir, localName),
      path.join(installDir, localName),
    ]);
    expect(error.message).toContain(embedded);
  });

  test("never checks the working directory when releaseDir is not set", async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await place(path.join(dir, "target", "release", localName));
      const error = await getLibPath(libName, { installDir }).catch((e) => e);
      expect(error).toBeInstanceOf(LibraryNotFoundError);
      expect(error.candidates).toEqual([path.join(installDir, localName)]);
    } finally {
      process.chdir(cwd);
    }
  });

  test("resolves a relative releaseDir to an absolute path", async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const built = path.join(releaseDir, localName);
      await place(built);
      const found = await getLibPath(libName, {
        releaseDir: "release",
        installDir,
      });
      expect(found).toBe(path.join(process.cwd(), "release", localName));
      expect(path.isAbsolute(found)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  test("throws with the URL and leaves nothing behind when the download fails", async () => {
    const error = await getLibPath("missing_lib", {
      releaseDir,
      installDir,
      baseUri: baseUri.replace("releases", "nothing"),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.candidates.at(-1)).toContain("/nothing/");
    expect(error.cause).toBeInstanceOf(Error);
    expect(
      await Bun.file(
        path.join(installDir, buildLocalLibName("missing_lib", suffix)),
      ).exists(),
    ).toBe(false);
  });

  test("throws and cleans up when the download cannot be saved", async () => {
    await mkdir(path.join(installDir, localName), { recursive: true });
    const error = await getLibPath(libName, {
      releaseDir,
      installDir,
      baseUri,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(await readdir(installDir)).toEqual([localName]);
  });

  test("throws when the server is unreachable", async () => {
    const error = await getLibPath(libName, {
      releaseDir,
      installDir,
      baseUri: "http://localhost:1/x",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.cause).toBeDefined();
  });

  test("skips the release dir when releaseDir is null", async () => {
    await place(path.join(releaseDir, localName));
    const installed = path.join(installDir, localName);
    await place(installed);
    expect(await getLibPath(libName, { releaseDir: null, installDir })).toBe(
      installed,
    );
    const error = await getLibPath(libName, {
      releaseDir: null,
      installDir: dir,
    }).catch((e) => e);
    expect(error.candidates).toEqual([path.join(dir, localName)]);
  });
});

describe("resolveInstallDir", () => {
  const root = path.resolve(path.sep, "home", "user", ".mycli");
  const defaultDir = path.join(os.homedir(), ".flowscripter", "lib");

  test("defaults to ~/.flowscripter/lib", () => {
    expect(resolveInstallDir()).toBe(defaultDir);
    expect(resolveInstallDir({})).toBe(defaultDir);
  });

  test("uses <root>/lib for a package under <root>/plugins/node_modules", () => {
    const pkg = path.join(root, "plugins", "node_modules", "my-plugin");
    expect(resolveInstallDir({ moduleDir: pkg })).toBe(path.join(root, "lib"));
    expect(resolveInstallDir({ moduleDir: path.join(pkg, "dist") })).toBe(
      path.join(root, "lib"),
    );
  });

  test("uses <root>/lib for a scoped package under <root>/plugins/node_modules", () => {
    const moduleDir = path.join(
      root,
      "plugins",
      "node_modules",
      "@acme",
      "my-plugin",
      "src",
    );
    expect(resolveInstallDir({ moduleDir })).toBe(path.join(root, "lib"));
  });

  test("uses <root>/lib for the plugins node_modules folder itself", () => {
    const moduleDir = path.join(root, "plugins", "node_modules");
    expect(resolveInstallDir({ moduleDir })).toBe(path.join(root, "lib"));
  });

  test("prefers installDir over moduleDir", () => {
    const moduleDir = path.join(root, "plugins", "node_modules", "my-plugin");
    expect(resolveInstallDir({ installDir: "/custom", moduleDir })).toBe(
      "/custom",
    );
  });

  test("falls back to the default outside plugins/node_modules", () => {
    for (const moduleDir of [
      path.join(path.sep, "projects", "my-plugin", "src"),
      path.join(
        path.sep,
        "projects",
        "app",
        "node_modules",
        "my-plugin",
        "src",
      ),
      path.join(
        root,
        "plugins",
        "node_modules",
        "my-plugin",
        "node_modules",
        "dep",
      ),
      "/$bunfs/root",
    ]) {
      expect(resolveInstallDir({ moduleDir })).toBe(defaultDir);
    }
  });
});

describe("getLibPath with moduleDir", () => {
  test("downloads into <root>/lib for a package under <root>/plugins/node_modules", async () => {
    const moduleDir = path.join(
      dir,
      "plugins",
      "node_modules",
      "@acme",
      "my-plugin",
      "dist",
    );
    const installed = path.join(dir, "lib", localName);
    expect(await getLibPath(libName, { moduleDir, baseUri })).toBe(installed);
    expect(await Bun.file(installed).text()).toBe("remote");
    expect(await getLibPath(libName, { moduleDir })).toBe(installed);
    expect(requests).toEqual([remoteName]);
  });

  test("uses installDir over moduleDir", async () => {
    const moduleDir = path.join(dir, "plugins", "node_modules", "my-plugin");
    expect(await getLibPath(libName, { moduleDir, installDir, baseUri })).toBe(
      path.join(installDir, localName),
    );
    expect(await Bun.file(path.join(dir, "lib", localName)).exists()).toBe(
      false,
    );
  });
});

describe("getLibPath with verifySha256", () => {
  const installed = () => path.join(installDir, localName);
  const stamp = () => `${installed()}.verified`;
  const statLine = async (file: string) => {
    const stats = await stat(file, { bigint: true });
    return `${stats.size} ${stats.mtimeNs} ${stats.ino}\n`;
  };
  const installVerified = async () => {
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "remote");
    await Bun.write(`${installed()}.shasum`, `${remoteDigest}  ${localName}\n`);
  };

  test("installs a download whose digest matches and stores its .shasum", async () => {
    shasums.set(`${remoteName}.shasum`, `${remoteDigest}  ${remoteName}\n`);
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(requests).toEqual([`${remoteName}.shasum`, remoteName]);
    expect(await Bun.file(installed()).text()).toBe("remote");
    expect(await Bun.file(`${installed()}.shasum`).text()).toBe(
      `${remoteDigest}  ${localName}\n`,
    );
    expect((await readdir(installDir)).sort()).toEqual([
      localName,
      `${localName}.shasum`,
      `${localName}.verified`,
    ]);
    expect(await Bun.file(`${installed()}.verified`).text()).toBe(
      await statLine(installed()),
    );
  });

  test("uses a verified installed copy without downloading", async () => {
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "remote");
    await Bun.write(`${installed()}.shasum`, `${remoteDigest}  ${localName}\n`);
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(requests).toEqual([]);
  });

  test("throws and installs nothing when the downloaded digest does not match", async () => {
    shasums.set(`${remoteName}.shasum`, sha256("something else"));
    const error = await getLibPath(libName, {
      installDir,
      baseUri,
      verifySha256: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.cause.message).toContain("sha256 mismatch");
    expect(await readdir(installDir)).toEqual([]);
  });

  test("downloads once more when the installed copy was tampered with", async () => {
    shasums.set(`${remoteName}.shasum`, remoteDigest);
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "tampered");
    await Bun.write(`${installed()}.shasum`, remoteDigest);
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(requests).toEqual([`${remoteName}.shasum`, remoteName]);
    expect(await Bun.file(installed()).text()).toBe("remote");
  });

  test("throws when the installed copy was tampered with and the download also fails", async () => {
    shasums.set(`${remoteName}.shasum`, sha256("something else"));
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "tampered");
    await Bun.write(`${installed()}.shasum`, remoteDigest);
    const error = await getLibPath(libName, {
      installDir,
      baseUri,
      verifySha256: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(requests).toEqual([`${remoteName}.shasum`, remoteName]);
  });

  test("throws without loading a tampered installed copy when there is no baseUri", async () => {
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "tampered");
    await Bun.write(`${installed()}.shasum`, remoteDigest);
    const error = await getLibPath(libName, {
      installDir,
      verifySha256: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.cause.message).toContain("failed sha256 verification");
  });

  test("downloads again when the installed copy has no .shasum", async () => {
    shasums.set(`${remoteName}.shasum`, remoteDigest);
    await place(installed());
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(requests).toEqual([`${remoteName}.shasum`, remoteName]);
    expect(await Bun.file(installed()).text()).toBe("remote");
  });

  test("throws without downloading the library when the published .shasum is missing", async () => {
    const error = await getLibPath(libName, {
      installDir,
      baseUri,
      verifySha256: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.cause.message).toContain("HTTP 404");
    expect(requests).toEqual([`${remoteName}.shasum`]);
    expect(await Bun.file(installed()).exists()).toBe(false);
  });

  test("throws when the published .shasum is not a digest", async () => {
    shasums.set(`${remoteName}.shasum`, "not a digest");
    const error = await getLibPath(libName, {
      installDir,
      baseUri,
      verifySha256: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(error.cause.message).toContain("Invalid shasum");
  });

  test("does not verify the embedded asset or the release build", async () => {
    await place(embedded);
    expect(
      await getLibPath(libName, { embedded, installDir, verifySha256: true }),
    ).toBe(embedded);
    const built = path.join(releaseDir, localName);
    await place(built);
    expect(
      await getLibPath(libName, { releaseDir, installDir, verifySha256: true }),
    ).toBe(built);
  });

  test("writes the .verified stamp after hashing a valid installed copy", async () => {
    await installVerified();
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(await Bun.file(stamp()).text()).toBe(await statLine(installed()));
    expect(requests).toEqual([]);
  });

  test("skips hashing while the stamp matches the installed copy", async () => {
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "unhashed");
    await Bun.write(`${installed()}.shasum`, remoteDigest);
    await Bun.write(stamp(), await statLine(installed()));
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(requests).toEqual([]);
    expect(await Bun.file(installed()).text()).toBe("unhashed");
  });

  test("rehashes and rewrites the stamp when the size differs", async () => {
    await installVerified();
    const [, mtime, ino] = (await statLine(installed())).trim().split(" ");
    await Bun.write(stamp(), `999 ${mtime} ${ino}\n`);
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(await Bun.file(stamp()).text()).toBe(await statLine(installed()));
    expect(requests).toEqual([]);
  });

  test("rehashes and rewrites the stamp when the mtime differs", async () => {
    await installVerified();
    await Bun.write(stamp(), await statLine(installed()));
    await utimes(installed(), new Date(2000, 0, 1), new Date(2000, 0, 1));
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(await Bun.file(stamp()).text()).toBe(await statLine(installed()));
    expect(requests).toEqual([]);
  });

  test("rehashes when the stamp is missing", async () => {
    await mkdir(installDir, { recursive: true });
    await Bun.write(installed(), "tampered");
    await Bun.write(`${installed()}.shasum`, remoteDigest);
    const error = await getLibPath(libName, {
      installDir,
      verifySha256: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(LibraryNotFoundError);
    expect(await Bun.file(stamp()).exists()).toBe(false);
  });

  test("catches a tampered installed copy whose mtime changed", async () => {
    shasums.set(`${remoteName}.shasum`, remoteDigest);
    await installVerified();
    await Bun.write(stamp(), await statLine(installed()));
    await Bun.write(installed(), "tamper");
    await utimes(installed(), new Date(2001, 0, 1), new Date(2001, 0, 1));
    expect(
      await getLibPath(libName, { installDir, baseUri, verifySha256: true }),
    ).toBe(installed());
    expect(requests).toEqual([`${remoteName}.shasum`, remoteName]);
    expect(await Bun.file(installed()).text()).toBe("remote");
    expect(await Bun.file(stamp()).text()).toBe(await statLine(installed()));
  });
});

describe("getLibPath with version", () => {
  const versioned = (version: string) =>
    path.join(installDir, libName, version, localName);

  test("downloads into <installDir>/<libName>/<version>/", async () => {
    expect(
      await getLibPath(libName, { installDir, baseUri, version: "1.2.3" }),
    ).toBe(versioned("1.2.3"));
    expect(await Bun.file(versioned("1.2.3")).text()).toBe("remote");
    expect(requests).toEqual([remoteName]);
  });

  test("uses the installed copy of that version without downloading", async () => {
    await place(versioned("1.2.3"));
    expect(
      await getLibPath(libName, { installDir, baseUri, version: "1.2.3" }),
    ).toBe(versioned("1.2.3"));
    expect(requests).toEqual([]);
  });

  test("downloads a new version even when an older one is installed", async () => {
    await place(versioned("1.2.2"));
    await place(path.join(installDir, localName));
    expect(
      await getLibPath(libName, { installDir, baseUri, version: "1.2.3" }),
    ).toBe(versioned("1.2.3"));
    expect(requests).toEqual([remoteName]);
  });

  test("removes the other versions and the unversioned copy after a download", async () => {
    await place(versioned("1.2.1"));
    await place(versioned("1.2.2"));
    for (const extension of ["", ".shasum", ".verified"]) {
      await place(path.join(installDir, localName + extension));
    }
    const otherLib = buildLocalLibName("other_lib", suffix);
    await place(path.join(installDir, otherLib));
    await place(path.join(installDir, "other_lib", "1.2.2", otherLib));

    await getLibPath(libName, { installDir, baseUri, version: "1.2.3" });

    expect(await readdir(path.join(installDir, libName))).toEqual(["1.2.3"]);
    expect((await readdir(installDir)).sort()).toEqual(
      [libName, otherLib, "other_lib"].sort(),
    );
    expect(
      await Bun.file(
        path.join(installDir, "other_lib", "1.2.2", otherLib),
      ).exists(),
    ).toBe(true);
  });

  test("leaves the other copies alone when the installed version is used", async () => {
    await place(versioned("1.2.2"));
    await place(versioned("1.2.3"));
    await getLibPath(libName, { installDir, baseUri, version: "1.2.3" });
    expect((await readdir(path.join(installDir, libName))).sort()).toEqual([
      "1.2.2",
      "1.2.3",
    ]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still returns the library when an old copy cannot be removed",
    async () => {
      const locked = path.join(installDir, libName, "1.2.2", "locked");
      await place(path.join(locked, localName));
      await chmod(locked, 0o555);
      try {
        expect(
          await getLibPath(libName, { installDir, baseUri, version: "1.2.3" }),
        ).toBe(versioned("1.2.3"));
        expect(await Bun.file(path.join(locked, localName)).exists()).toBe(
          true,
        );
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  test("rejects a version that is not a plain folder name", async () => {
    for (const version of ["", "..", "../1.0.0", "1.0.0/x", "1.0.0\\x"]) {
      await expect(
        getLibPath(libName, { installDir, baseUri, version }),
      ).rejects.toThrow("Invalid version");
    }
    expect(requests).toEqual([]);
  });

  test("uses the moduleDir install folder", async () => {
    const moduleDir = path.join(dir, "plugins", "node_modules", "my-plugin");
    expect(
      await getLibPath(libName, { moduleDir, baseUri, version: "1.2.3" }),
    ).toBe(path.join(dir, "lib", libName, "1.2.3", localName));
  });

  test("does not use the version for the embedded asset or the release build", async () => {
    await place(path.join(releaseDir, localName));
    expect(
      await getLibPath(libName, {
        releaseDir,
        installDir,
        baseUri,
        version: "1.2.3",
      }),
    ).toBe(path.join(releaseDir, localName));
  });
});
