import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { suffix } from "bun:ffi";
import {
  getLibPath,
  LibraryNotFoundError,
  type LoadLibraryOptions,
} from "../index.ts";
import { buildLocalLibName } from "../src/lib-name.ts";
import { createLoadLibrary } from "../src/load-library.ts";

const fixtures = path.join(import.meta.dir, "fixtures", "provenance");
const fixtureName = "flowscripter_io_cli_hash_native.x64.dll";
const libName = "ffi_loader_provenance_test";
const localName = buildLocalLibName(libName, suffix);
const repository = "flowscripter/flowscripter-io-cli-hash-native";
const workflow =
  "flowscripter/.github/.github/workflows/release-bun-rust-library.yml";

let genuineLib: Uint8Array<ArrayBuffer>;
let genuineBundle: string;
let attestedDigest: string;
let lib: Uint8Array<ArrayBuffer>;
let bundle: string | "missing";
let offline: boolean;
let requests: string[];
let server: ReturnType<typeof Bun.serve>;
let dropServer: Bun.TCPSocketListener;
let dropped: number;
let baseUri: string;
let dir: string;
let installDir: string;

interface BundleJson {
  dsseEnvelope: { payload: string; signatures: { sig: string }[] };
  verificationMaterial: { tlogEntries: { canonicalizedBody: string }[] };
}

const sha256 = (data: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

beforeAll(async () => {
  genuineLib = await Bun.file(path.join(fixtures, fixtureName)).bytes();
  genuineBundle = await Bun.file(
    path.join(fixtures, fixtureName + ".sigstore.json"),
  ).text();
  attestedDigest = sha256(genuineLib);
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const name = new URL(req.url).pathname.slice("/releases/".length);
      requests.push(name);
      if (offline) {
        return new Response("offline", { status: 503 });
      }
      if (name.endsWith(".sigstore.json")) {
        if (bundle === "missing") {
          return new Response("nope", { status: 404 });
        }
        return new Response(bundle);
      }
      if (name.endsWith(".shasum")) {
        return new Response(`${attestedDigest}  ${fixtureName}\n`);
      }
      return new Response(lib);
    },
  });
  baseUri = `http://localhost:${server.port}/releases`;
  dropServer = Bun.listen({
    hostname: "localhost",
    port: 0,
    socket: {
      open(socket) {
        dropped++;
        socket.end();
      },
      data() {},
    },
  });
});

afterAll(() => {
  server.stop(true);
  dropServer.stop(true);
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ffi-loader-provenance-"));
  installDir = path.join(dir, "install");
  lib = genuineLib;
  bundle = genuineBundle;
  offline = false;
  requests = [];
  dropped = 0;
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const options = (
  verifyProvenance: LoadLibraryOptions["verifyProvenance"] = {
    repository,
    workflow,
  },
): LoadLibraryOptions => ({ baseUri, installDir, verifyProvenance });

const installedFiles = () => readdir(installDir).catch(() => [] as string[]);

/** Returns the genuine bundle with `edit` applied to its parsed JSON. */
function tamperedBundle(edit: (json: BundleJson) => void): string {
  const json = JSON.parse(genuineBundle);
  edit(json);
  return JSON.stringify(json);
}

/** Flips one byte of a base64 string. */
function flipBase64(value: string, index = 10): string {
  const bytes = Buffer.from(value, "base64");
  bytes[index] = bytes[index]! ^ 0x01;
  return bytes.toString("base64");
}

async function expectRefused(opts = options()): Promise<LibraryNotFoundError> {
  const error = await getLibPath(libName, opts).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LibraryNotFoundError);
  expect(await installedFiles()).toEqual([]);
  return error as LibraryNotFoundError;
}

describe("verifyProvenance", () => {
  test("installs a library whose bundle verifies and stores the attested digest", async () => {
    const libPath = await getLibPath(libName, options());
    expect(libPath).toBe(path.join(installDir, localName));
    expect(await Bun.file(libPath).bytes()).toEqual(genuineLib);
    expect((await Bun.file(libPath + ".shasum").text()).split(/\s+/)[0]).toBe(
      attestedDigest,
    );
    expect(await Bun.file(libPath + ".verified").exists()).toBe(true);
    expect(requests.some((name) => name.endsWith(".shasum"))).toBe(false);
    expect(requests[0]!.endsWith(".sigstore.json")).toBe(true);
  });

  test("loadLibrary opens the verified library", async () => {
    const opened: string[] = [];
    const load = createLoadLibrary(((file: string) => {
      opened.push(file);
      return { symbols: {}, close() {} };
    }) as unknown as Parameters<typeof createLoadLibrary>[0]);
    await load(libName, {}, options());
    expect(opened).toEqual([path.join(installDir, localName)]);
  });

  test.each([
    [
      "a flipped signature byte",
      (json: BundleJson) => {
        json.dsseEnvelope.signatures[0].sig = flipBase64(
          json.dsseEnvelope.signatures[0].sig,
        );
      },
    ],
    [
      "a changed DSSE payload",
      (json: BundleJson) => {
        const statement = JSON.parse(
          Buffer.from(json.dsseEnvelope.payload, "base64").toString("utf8"),
        );
        statement.subject[0].digest.sha256 = "0".repeat(64);
        json.dsseEnvelope.payload = Buffer.from(
          JSON.stringify(statement),
        ).toString("base64");
      },
    ],
    [
      "a changed tlog canonicalizedBody",
      (json: BundleJson) => {
        const entry = json.verificationMaterial.tlogEntries[0];
        entry.canonicalizedBody = flipBase64(entry.canonicalizedBody, 40);
      },
    ],
  ])("refuses a bundle with %s", async (_, edit) => {
    bundle = tamperedBundle(edit);
    await expectRefused();
  });

  test("refuses a library that isn't the attested one", async () => {
    lib = genuineLib.slice();
    lib[100] = lib[100]! ^ 0x01;
    const error = await expectRefused();
    expect(String((error.cause as Error).message)).toContain(
      "is not an attested digest",
    );
  });

  test("refuses a bundle from another repository", async () => {
    await expectRefused(
      options({ repository: "flowscripter/io-plugin-filesystem-native" }),
    );
  });

  test("refuses a bundle signed by another workflow", async () => {
    await expectRefused(
      options({
        repository,
        workflow:
          "flowscripter/.github/.github/workflows/release-bun-executable.yml",
      }),
    );
  });

  test("accepts the right repository with no workflow", async () => {
    expect(await getLibPath(libName, options({ repository }))).toBe(
      path.join(installDir, localName),
    );
  });

  test("refuses a missing bundle without fetching the library or a .shasum", async () => {
    bundle = "missing";
    await expectRefused();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.endsWith(".sigstore.json")).toBe(true);
  });

  test("refuses when the bundle request is dropped, without a second request", async () => {
    await expectRefused({
      ...options(),
      baseUri: `http://localhost:${dropServer.port}/releases`,
    });
    expect(dropped).toBe(1);
  });

  test("later starts use the installed copy offline without verifying the bundle", async () => {
    const libPath = await getLibPath(libName, options());
    offline = true;
    requests = [];
    expect(await getLibPath(libName, options())).toBe(libPath);
    const later = new Date(Date.now() + 60_000);
    await utimes(libPath, later, later);
    expect(await getLibPath(libName, options())).toBe(libPath);
    expect(requests).toEqual([]);
  });

  test("a corrupted installed copy is downloaded and verified again once", async () => {
    const libPath = await getLibPath(libName, options());
    await Bun.write(libPath, "corrupt");
    requests = [];
    expect(await getLibPath(libName, options())).toBe(libPath);
    expect(await Bun.file(libPath).bytes()).toEqual(genuineLib);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.endsWith(".sigstore.json")).toBe(true);
  });

  test("an installed copy without a .shasum is downloaded and verified again once", async () => {
    const libPath = await getLibPath(libName, options());
    await rm(libPath + ".shasum");
    await rm(libPath + ".verified");
    requests = [];
    expect(await getLibPath(libName, options())).toBe(libPath);
    expect(requests).toHaveLength(2);
    expect(await Bun.file(libPath + ".shasum").exists()).toBe(true);
  });

  test("ignores verifySha256 when both are set", async () => {
    await getLibPath(libName, { ...options(), verifySha256: true });
    expect(requests.some((name) => name.endsWith(".shasum"))).toBe(false);
  });

  test.each([
    { repository: "flowscripter" },
    { repository: "flowscripter/a/b" },
    { repository, workflow: "flowscripter/.github/release.yml" },
    {
      repository,
      workflow: `${workflow}@refs/heads/v1`,
    },
  ])("rejects invalid options %p before any request", async (policy) => {
    const error = await getLibPath(libName, options(policy)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(LibraryNotFoundError);
    expect(requests).toEqual([]);
  });

  test("without verifyProvenance the verifier is never loaded", async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "fixtures", "no_sigstore.ts"),
        baseUri,
        dir,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const ext = localName;
    expect(JSON.parse(stdout)).toEqual({
      sha256: [ext, `${ext}.shasum`, `${ext}.verified`],
      none: [ext],
      blocked: true,
    });
  });
});
