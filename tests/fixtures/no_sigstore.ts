import { readdir } from "node:fs/promises";
import path from "node:path";

Bun.plugin({
  name: "block-sigstore",
  setup(build) {
    build.onResolve({ filter: /^@sigstore\// }, (args) => {
      throw new Error(`${args.path} must not be loaded`);
    });
  },
});

const [baseUri, dir] = process.argv.slice(2) as [string, string];
const { getLibPath } = await import("../../index.ts");
const libName = "ffi_loader_provenance_test";
const result: Record<string, unknown> = {};
for (const [key, verifySha256] of [
  ["sha256", true],
  ["none", false],
] as const) {
  const installDir = path.join(dir, key);
  await getLibPath(libName, { baseUri, installDir, verifySha256 });
  result[key] = (await readdir(installDir)).sort();
}
result.blocked = await import("@sigstore/verify").then(
  () => false,
  () => true,
);
console.log(JSON.stringify(result));
