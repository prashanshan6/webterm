// Download chrome-headless-shell from Chrome for Testing into the data
// directory, for machines that have internet access.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { dataDir } from "./chrome.ts";

const VERSIONS_URL = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

/** Chrome for Testing's name for this machine, or undefined if it publishes no build. */
export function platformName(platform: string = process.platform, arch: string = process.arch): string | undefined {
  if (platform === "linux" && arch === "x64") return "linux64";
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (platform === "win32") return arch === "x64" ? "win64" : arch === "ia32" ? "win32" : undefined;
  return undefined;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Unix permission bits, or 0 when the archive does not record them. */
  mode: number;
}

/** Read a zip archive held in memory (stored and deflated entries, no zip64). */
export function readZip(file: Uint8Array): ZipEntry[] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let end = file.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip archive");
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("corrupt zip directory");
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const madeBy = view.getUint16(offset + 4, true) >> 8;
    const externalAttributes = view.getUint32(offset + 38, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(file.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;

    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const raw = file.subarray(dataStart, dataStart + compressedSize);
    if (method !== 0 && method !== 8) throw new Error(`unsupported zip compression in ${name}`);
    entries.push({
      name,
      data: method === 8 ? inflateRawSync(raw) : raw,
      mode: madeBy === 3 ? (externalAttributes >>> 16) & 0o777 : 0,
    });
  }
  return entries;
}

export async function installBrowser(log: (line: string) => void): Promise<string> {
  const platform = platformName();
  if (!platform) {
    throw new Error(
      `Chrome for Testing publishes no build for ${process.platform}-${process.arch}. ` +
        "Install Chromium with the system package manager and pass --browser <path>.",
    );
  }
  log("Looking up the current stable chrome-headless-shell...");
  const response = await fetch(VERSIONS_URL);
  if (!response.ok) throw new Error(`cannot read ${VERSIONS_URL}: HTTP ${response.status}`);
  const versions = (await response.json()) as any;
  const stable = versions.channels.Stable;
  const download = stable.downloads["chrome-headless-shell"].find((entry: any) => entry.platform === platform);
  if (!download) throw new Error(`no chrome-headless-shell download for ${platform}`);

  log(`Downloading version ${stable.version} for ${platform}...`);
  const archive = await fetch(download.url);
  if (!archive.ok) throw new Error(`cannot download ${download.url}: HTTP ${archive.status}`);
  const bytes = new Uint8Array(await archive.arrayBuffer());
  log(`Unpacking ${(bytes.length / 1048576).toFixed(0)} MB...`);

  const target = join(dataDir(), "browser");
  mkdirSync(target, { recursive: true });
  for (const entry of readZip(bytes)) {
    const path = normalize(join(target, entry.name));
    // Refuse archive entries that would land outside the target directory.
    if (!path.startsWith(target + sep)) throw new Error(`unsafe path in archive: ${entry.name}`);
    if (entry.name.endsWith("/")) {
      mkdirSync(path, { recursive: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.data);
    if (entry.mode && process.platform !== "win32") chmodSync(path, entry.mode);
  }
  log(`Installed in ${target}`);
  return target;
}
