/** The package version, read from package.json next to the build output. */
import { readFileSync } from "node:fs";

function read(): string {
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const v = (JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { name?: string; version?: string });
      if (v.name === "onetray-cli" && v.version) return v.version;
    } catch {
      // try the next location
    }
  }
  return "0.0.0";
}

export const VERSION = read();
