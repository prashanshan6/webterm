// Build a self-contained archive for a machine without internet access:
// the webterm binary with chrome-headless-shell beside it.
//
//   bun scripts/bundle.ts [linux-x64]
//
// Output: dist/webterm-<target>.tar.gz. On the target machine:
//   tar xzf webterm-linux-x64.tar.gz && ./webterm/webterm --doctor

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readZip } from "../src/install.ts";

const TARGETS: Record<string, { bun: string; chrome: string }> = {
  "linux-x64": { bun: "bun-linux-x64", chrome: "linux64" },
  "darwin-arm64": { bun: "bun-darwin-arm64", chrome: "mac-arm64" },
  "darwin-x64": { bun: "bun-darwin-x64", chrome: "mac-x64" },
};

export interface TarEntry {
  name: string;
  data: Uint8Array;
  mode: number;
  directory?: boolean;
}

/** Write a ustar archive. Unlike the system tar on Windows, this keeps the executable bits. */
export function writeTar(entries: TarEntry[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const put = (text: string, offset: number, length: number) => header.set(encoder.encode(text).subarray(0, length), offset);
    let name = entry.name;
    let prefix = "";
    if (encoder.encode(name).length > 100) {
      // Long paths are split at a slash into the prefix and name fields.
      const cut = name.lastIndexOf("/", 155);
      if (cut === -1 || name.length - cut - 1 > 100) throw new Error(`path too long for tar: ${name}`);
      prefix = name.slice(0, cut);
      name = name.slice(cut + 1);
    }
    const size = entry.directory ? 0 : entry.data.length;
    put(name, 0, 100);
    put(entry.mode.toString(8).padStart(7, "0") + "\0", 100, 8);
    put("0000000\0", 108, 8);
    put("0000000\0", 116, 8);
    put(size.toString(8).padStart(11, "0") + "\0", 124, 12);
    put("00000000000\0", 136, 12); // fixed timestamp keeps the archive reproducible
    put("        ", 148, 8);
    put(entry.directory ? "5" : "0", 156, 1);
    put("ustar\0" + "00", 257, 8);
    put(prefix, 345, 155);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    put(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(header);
    if (size > 0) {
      blocks.push(entry.data);
      const padding = (512 - (size % 512)) % 512;
      if (padding) blocks.push(new Uint8Array(padding));
    }
  }
  blocks.push(new Uint8Array(1024));
  return Buffer.concat(blocks);
}

if (import.meta.main) {
  const target = process.argv[2] ?? "linux-x64";
  const spec = TARGETS[target];
  if (!spec) {
    console.error(`unknown target ${target}; available: ${Object.keys(TARGETS).join(", ")}`);
    process.exit(2);
  }
  const root = join(import.meta.dir, "..");
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });

  console.log(`Building webterm for ${target}...`);
  const binary = join(dist, `webterm-${target}`);
  const build = spawnSync(
    process.execPath,
    ["build", "--compile", "--minify", `--target=${spec.bun}`, join(root, "src", "cli.ts"), "--outfile", binary],
    { stdio: "inherit" },
  );
  if (build.status !== 0) process.exit(build.status ?? 1);

  console.log("Looking up the current stable chrome-headless-shell...");
  const versions = (await (await fetch("https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json")).json()) as any;
  const stable = versions.channels.Stable;
  const download = stable.downloads["chrome-headless-shell"].find((entry: any) => entry.platform === spec.chrome);
  console.log(`Downloading version ${stable.version}...`);
  const response = await fetch(download.url);
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  const zip = new Uint8Array(await response.arrayBuffer());

  const entries: TarEntry[] = [
    { name: "webterm/", data: new Uint8Array(0), mode: 0o755, directory: true },
    { name: "webterm/webterm", data: readFileSync(binary), mode: 0o755 },
  ];
  for (const entry of readZip(zip)) {
    const directory = entry.name.endsWith("/");
    entries.push({ name: `webterm/${entry.name}`, data: entry.data, mode: entry.mode || (directory ? 0o755 : 0o644), directory });
  }
  const archive = join(dist, `webterm-${target}.tar.gz`);
  writeFileSync(archive, gzipSync(writeTar(entries)));
  console.log(`Wrote ${archive} (${(readFileSync(archive).length / 1048576).toFixed(0)} MB, Chrome ${stable.version})`);
}
