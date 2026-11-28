import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const typecheck = Bun.spawn(["bun", "run", "typecheck"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (await typecheck.exited) throw new Error("SDK typecheck failed");
const version = (await Bun.file(join(root, "server/package.json")).json()).version as string;
if ((await Bun.file(join(root, "client/package.json")).json()).version !== version) throw new Error("SDK package versions must match");
if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error("SDK version must be semver");
const release = join(root, "assets/releases", version);
// shortcut: clean builds contain this version only; restore older releases before serving existing browser imports across upgrades.
await mkdir(release, { recursive: true });
const guide = await Bun.file(join(root, "guide.md")).text();
await Bun.write(join(release, "guide.md"), guide);
const files: Record<string, { path: string; sha256: string; size: number }> = {};
for (const kind of ["server", "client"] as const) {
  const packageDir = join(root, kind), dist = join(packageDir, "dist");
  await mkdir(dist, { recursive: true });
  for (const format of kind === "server" ? ["esm", "cjs"] as const : ["esm"] as const) {
    const result = await Bun.build({
      entrypoints: [join(packageDir, "src/index.ts")], target: kind === "server" ? "node" : "browser",
      format, minify: true, packages: "bundle",
    });
    if (!result.success) throw new AggregateError(result.logs, "SDK bundle failed");
    await Bun.write(join(dist, format === "cjs" ? "index.cjs" : "index.js"), result.outputs[0]);
  }
  for (const dir of ["shared", kind]) await cp(join(root, ".types", dir), join(dist, dir), { recursive: true });
  await Bun.write(join(packageDir, "README.md"), guide);
  for (const name of ["LICENSE", "NOTICE"]) await cp(join(root, "..", name), join(packageDir, name));
  await cp(join(root, "node_modules/jose/LICENSE.md"), join(dist, "jose-LICENSE.md"));
  const filename = join(release, `${kind}-sdk.tgz`);
  const pack = Bun.spawn(["bun", "pm", "pack", "--ignore-scripts", "--filename", filename, "--quiet"], { cwd: packageDir, stdout: "inherit", stderr: "inherit" });
  if (await pack.exited) throw new Error("SDK packaging failed");
  const bytes = await Bun.file(filename).arrayBuffer();
  files[kind] = { path: `/sdk/releases/${version}/${kind}-sdk.tgz`, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), size: bytes.byteLength };
  if (kind === "client") {
    await mkdir(join(release, "client"), { recursive: true });
    await cp(join(dist, "index.js"), join(release, "client/index.js"));
  }
}
await Bun.write(join(root, "assets/manifest.json"), JSON.stringify({ schema_version: 1, version, files, browser_module: `/sdk/releases/${version}/client/index.js`, guide: `/sdk/releases/${version}/guide.md`, runtimes: { server: "Node.js >=22 or Bun >=1.3", client: "Modern browsers with Web Crypto, fetch, ReadableStream and AbortSignal.any" } }, null, 2) + "\n");
console.log(`Built new-api SDK ${version}`);
