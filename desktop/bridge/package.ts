/** Build a local installable package. Never install, start or restart the app here. */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const app = resolve(import.meta.dir, "..");
const root = resolve(app, "..");
const target = process.platform === "darwin" ? "macos" : "linux";
if (process.platform !== "darwin" && process.platform !== "linux") throw Error("Requires macOS or Linux.");
const directory = mkdtempSync(join(tmpdir(), "domo-package-"));
const helperName = "bridge/bin/domo-app-bridge";
const helper = join(directory, helperName);
const sign = process.env.DOMO_SIGN_IDENTITY || "-";

async function run(program: string, ...args: string[]) {
  const child = Bun.spawn([program, ...args], {
    cwd: directory, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    env: { ...process.env, NSH_TSC: join(root, "node_modules/.bin/tsc") },
  });
  if (await child.exited) throw Error(program + " failed.");
}

try {
  // The release manifest grants no PATH lookup. Only the executable shipped
  // with this exact build is started, even on a Finder launch with no shell.
  const manifest = await Bun.file(join(app, "nsh.json")).json();
  manifest.id = "dev.domo.app";
  manifest.assets = [helperName];
  manifest.capabilities.process.execute = [];
  writeFileSync(join(directory, "nsh.json"), JSON.stringify(manifest));
  copyFileSync(join(app, "Packaged.tsx"), join(directory, "Packaged.tsx"));
  symlinkSync(join(app, "src"), join(directory, "src"), "dir");
  mkdirSync(join(directory, "bridge/bin"), { recursive: true });
  await run(process.execPath, "build", "--compile", "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig", "--no-compile-autoload-package-json", "--no-compile-autoload-tsconfig",
    "--define", "DOMO_INSTALL=" + JSON.stringify({ root, bun: process.execPath }),
    join(app, "bridge/main.ts"), "--outfile", helper);
  if (target === "macos") {
    // Preserve the entitlement required by Bun's embedded JavaScriptCore when
    // NSH signs the nested executable and then the outer app.
    await run("/usr/bin/codesign", "--force", "--options", "runtime", "--entitlements",
      join(app, "bridge/helper.entitlements"), "--sign", sign, helper);
  }
  await run("nsh", "package", "Packaged.tsx", "--target", target, "--out", join(app, ".nsh/package"),
    ...(target === "macos" ? ["--sign", sign] : []));
} finally { rmSync(directory, { recursive: true, force: true }); }
