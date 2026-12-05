import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function repositoryRoot(directory) {
  let current = path.resolve(directory);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function isSensitiveAttachment(filePath) {
  const segments = String(filePath).toLowerCase().split(/[\\/]/);
  const name = segments.at(-1);
  return segments.some((segment) => [".ssh", ".aws", ".gnupg", ".git", ".hg", ".svn"].includes(segment)) ||
    name === ".env" ||
    (name.startsWith(".env.") && !/\.(example|sample|template)$/.test(name)) ||
    ["gateways.json", "credentials.json", "secrets.json", ".npmrc", ".pypirc", ".netrc", "_netrc", "id_rsa", "id_ed25519"].includes(name) ||
    /\.(pem|key|p12|pfx|kdbx)$/.test(name);
}

// Batch discovered candidates per repository. Explicit source slices are governed by the credential filter.
export function gitIgnoredAttachments(files) {
  const roots = new Map();
  const byDirectory = new Map();
  for (const file of files) {
    const directory = path.dirname(file);
    if (!byDirectory.has(directory)) byDirectory.set(directory, repositoryRoot(directory));
    const root = byDirectory.get(directory);
    if (!root) continue;
    if (!roots.has(root)) roots.set(root, new Map());
    roots.get(root).set(path.relative(root, file).split(path.sep).join("/"), file);
  }
  const ignored = new Set();
  for (const [root, entries] of roots) {
    const result = spawnSync("git", ["-C", root, "check-ignore", "--no-index", "-z", "--stdin"], {
      input: [...entries.keys()].join("\0") + "\0",
      encoding: "utf8", windowsHide: true, timeout: 1000, maxBuffer: 2 * 1024 * 1024,
    });
    if (result.status !== 0) continue;
    for (const relative of result.stdout.split("\0")) {
      const file = entries.get(relative);
      if (file) ignored.add(file);
    }
  }
  return ignored;
}
