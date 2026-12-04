#!/usr/bin/env node
/* Strip AppleDouble sidecars that macOS writes onto exFAT/FAT volumes.
 *
 * On drives without native resource-fork support, every file gets a binary
 * "._name" twin. `vite build` copies public/ verbatim, so those twins land in
 * dist/ and then travel into the PWA deploy and the APK's web assets, where
 * they are pure junk (a few KB each, plus one per directory). Run after the
 * build via the `postbuild` npm script; on a normal APFS/ext4 checkout it
 * finds nothing and exits immediately.
 */
import { readdir, lstat, unlink } from "node:fs/promises";
import path from "node:path";

const target = path.resolve(process.argv[2] ?? "dist");

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  let removed = 0;
  let bytes = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry);
    const stat = await lstat(full).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory()) {
      const nested = await walk(full);
      removed += nested.removed;
      bytes += nested.bytes;
      continue;
    }
    if (entry.startsWith("._") || entry === ".DS_Store") {
      await unlink(full).catch(() => {});
      removed += 1;
      bytes += stat.size;
    }
  }
  return { removed, bytes };
}

const root = await lstat(target).catch(() => null);
if (!root?.isDirectory()) {
  console.log(`prune-apple-double: nothing to do (${path.relative(process.cwd(), target) || target} is not a directory)`);
  process.exit(0);
}

const { removed, bytes } = await walk(target);
if (removed === 0) {
  console.log("prune-apple-double: no AppleDouble sidecars in dist — clean build output");
} else {
  console.log(`prune-apple-double: removed ${removed} sidecar file(s), ${(bytes / 1024).toFixed(1)} KB`);
}
