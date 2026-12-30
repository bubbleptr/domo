import { homedir } from "node:os";

// Model-written Markdown is untrusted. Validate again at the privileged end
// of the pipe. The sender cannot choose an application or pass arguments.
export function linkTarget(input: unknown, home: string) {
  if (typeof input !== "string" || input.length > 8192 || /[\x00-\x1f\x7f\\]/.test(input)) return null;
  const url = input.trim();
  try {
    if (/^https?:\/\/[^/\s]/i.test(url) && !/\s/.test(url)) {
      const parsed = new URL(url);
      if (parsed.username || parsed.password || !parsed.hostname) return null;
      return { kind: "external", value: parsed.href };
    }
    // No message body, headers, attachments or multiple recipients.
    if (/^mailto:[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(url)) return { kind: "external", value: url };
    if (!/^(?:file:\/\/|~)?\/(?!\/)/.test(url)) return null;
    const path = decodeURIComponent(url.replace(/^file:\/\//, ""));
    if (/[\x00-\x1f\x7f\\]/.test(path) || path.split("/").includes("..") || path.startsWith("//")) return null;
    const value = path.startsWith("~/") ? home.replace(/\/+$/, "") + path.slice(1) : path;
    return value.startsWith("/") && !value.startsWith("//") ? { kind: "reveal", value } : null;
  } catch { return null; }
}

export async function openLink(url: string) {
  const target = linkTarget(url, homedir());
  if (!target || process.platform !== "darwin") throw Error("Unsupported link.");
  // Local files are only revealed in Finder. Even an executable must never run.
  const args = target.kind === "reveal" ? ["-R", target.value] : [target.value];
  const opener = Bun.spawn(["/usr/bin/open", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (await opener.exited !== 0) throw Error("Cannot open link.");
}
