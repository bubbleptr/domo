import { existsSync } from "node:fs";
import { join } from "node:path";

function compiler() {
  if (process.platform !== "darwin") return process.execPath;
  // Older Bun versions can emit a Mach-O that macOS kills before main.
  // Keep the compiler separate from the Bun used to start the user's daemon.
  const arch = process.arch === "arm64" ? "aarch64" : "x64";
  const pinned = join(import.meta.dir, "../../node_modules/@oven/bun-darwin-" + arch, "bin/bun");
  return existsSync(pinned) ? pinned : process.execPath;
}

export function bridgeCommand(output: string, install?: { root: string; bun: string }): [string, ...string[]] {
  return [
    compiler(), "--no-env-file", "build", "--compile", "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig", "--no-compile-autoload-package-json", "--no-compile-autoload-tsconfig",
    ...(install ? ["--define", "DOMO_INSTALL=" + JSON.stringify(install)] : []),
    join(import.meta.dir, "main.ts"), "--outfile", output,
  ];
}

if (import.meta.main) {
  const output = join(import.meta.dir, "bin/domo-desktop-bridge");
  const run = (cmd: string[]) => Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" }).success;
  if (!run(bridgeCommand(output))) process.exit(1);
  if (process.platform === "darwin" && !run(["/usr/bin/codesign", "--verify", "--strict", output])) {
    throw Error("Invalid bridge signature. Install optional dependencies with bun install --frozen-lockfile or use Bun 1.5.0.");
  }
}
