// `webterm --doctor`: report whether this machine can run the browser, and
// what is missing if it cannot.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dataDir, findChrome, fontEnvironment } from "./chrome.ts";

export interface DoctorReport {
  lines: string[];
  ok: boolean;
}

/** Library names that `ldd` reports as unresolved. */
export function missingLibraries(lddOutput: string): string[] {
  const missing: string[] = [];
  for (const line of lddOutput.split("\n")) {
    const match = /^\s*(\S+)\s+=>\s+not found/.exec(line);
    if (match && !missing.includes(match[1]!)) missing.push(match[1]!);
  }
  return missing;
}

/**
 * Ubuntu 24.04 packages owning the libraries a minimal system lacks. Earlier
 * Debian and Ubuntu releases use the same names without the "t64" suffix.
 */
const DEB_PACKAGES: Record<string, string> = {
  "libasound.so.2": "libasound2t64",
  "libatk-1.0.so.0": "libatk1.0-0t64",
  "libatk-bridge-2.0.so.0": "libatk-bridge2.0-0t64",
  "libatspi.so.0": "libatspi2.0-0t64",
  "libgbm.so.1": "libgbm1",
  "libnspr4.so": "libnspr4",
  "libnss3.so": "libnss3",
  "libnssutil3.so": "libnss3",
  "libX11.so.6": "libx11-6",
  "libxcb.so.1": "libxcb1",
  "libXcomposite.so.1": "libxcomposite1",
  "libXdamage.so.1": "libxdamage1",
  "libXext.so.6": "libxext6",
  "libXfixes.so.3": "libxfixes3",
  "libxkbcommon.so.0": "libxkbcommon0",
  "libXrandr.so.2": "libxrandr2",
};

/** How to install the missing libraries with the package manager present. */
export function installHint(missing: string[], hasCommand: (name: string) => boolean): string[] {
  if (hasCommand("dnf") || hasCommand("yum")) {
    // RPM systems can install by the library a package provides.
    const provides = missing.map((lib) => `'${lib}()(64bit)'`).join(" ");
    return ["Install them with:", `  ${hasCommand("dnf") ? "dnf" : "yum"} install ${provides}`];
  }
  if (hasCommand("apt-get")) {
    const packages = [...new Set(missing.map((lib) => DEB_PACKAGES[lib]).filter(Boolean))];
    const unknown = missing.filter((lib) => !DEB_PACKAGES[lib]);
    const hint = ["Install them with (drop the \"t64\" suffixes before Ubuntu 24.04 / Debian 13):", `  apt-get install ${packages.join(" ")}`];
    if (unknown.length) hint.push(`No package is known here for: ${unknown.join(" ")}`);
    return hint;
  }
  return ["Install the packages that provide these libraries with the system's package manager."];
}

export function runDoctor(browserPath?: string): DoctorReport {
  const lines: string[] = [];
  let ok = true;
  lines.push(`platform        ${process.platform}-${process.arch}`);
  lines.push(`data directory  ${dataDir()}`);

  let path: string;
  try {
    path = findChrome(browserPath);
  } catch (error) {
    lines.push(`browser         NOT FOUND`, "", (error as Error).message);
    return { lines, ok: false };
  }
  lines.push(`browser         ${path}`);

  if (process.platform === "linux") {
    const ldd = spawnSync("ldd", [path], { encoding: "utf8" });
    if (ldd.error || ldd.status !== 0) {
      lines.push("libraries       could not be checked (ldd is not available)");
    } else {
      const missing = missingLibraries(ldd.stdout);
      if (missing.length) {
        ok = false;
        lines.push(`libraries       ${missing.length} missing: ${missing.join(" ")}`);
        lines.push("", ...installHint(missing, (name) => existsSync(`/usr/bin/${name}`)));
      } else {
        lines.push("libraries       all found");
      }
    }
    const fonts = spawnSync("fc-list", [], { encoding: "utf8" });
    const count = fonts.status === 0 ? fonts.stdout.split("\n").filter(Boolean).length : 0;
    lines.push(
      count > 0
        ? `system fonts    ${count}`
        : "system fonts    none (not needed: webterm draws page text with the terminal's own font)",
    );
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      lines.push("user            root: the browser's sandbox will be disabled (--no-sandbox)");
    } else if (process.env.WEBTERM_NO_SANDBOX === "1") {
      lines.push("sandbox         disabled by WEBTERM_NO_SANDBOX=1");
    }
  }

  const version = spawnSync(path, [...(process.env.WEBTERM_NO_SANDBOX === "1" ? ["--no-sandbox"] : []), "--version"], { encoding: "utf8", env: { ...process.env, ...fontEnvironment() }, timeout: 20000 });
  if (version.status === 0 && version.stdout.trim()) {
    lines.push(`browser version ${version.stdout.trim()}`);
  } else if (process.platform !== "win32" || !existsSync(path)) {
    // Windows browsers do not print a version; elsewhere this is a failure.
    ok = false;
    const reason = (version.stderr || version.error?.message || "no output").trim().split("\n").slice(-3).join("\n                ");
    lines.push(`browser version FAILED TO START: ${reason}`);
  }
  lines.push("", ok ? "This machine can run webterm." : "This machine cannot run webterm yet; see above.");
  return { lines, ok };
}
