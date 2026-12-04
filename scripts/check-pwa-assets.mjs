#!/usr/bin/env node
/* PWA build gate — verifies the installable artifact, not just that vite exited 0.
 *
 * Checks the built output for the things a browser needs to install and run the
 * app offline: a manifest that parses and points at files that actually exist
 * (and are real, non-empty images), a service worker, and an HTML shell whose
 * asset links are relative so a deploy under /QuizMaster-app/ still resolves.
 * Run after `vite build` via the `postbuild` npm script; exits 1 on anything
 * that would silently break install or offline mode.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const dist = path.resolve(process.argv[2] ?? "dist");
const problems = [];
const notes = [];

function fail(message) { problems.push(message); }

async function fileInfo(rel) {
  const full = path.join(dist, rel);
  const info = await stat(full).catch(() => null);
  if (!info?.isFile()) return null;
  return { full, size: info.size };
}

/** PNG width/height from the IHDR chunk (no image library needed). */
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const html = await readFile(path.join(dist, "index.html"), "utf8").catch(() => null);
if (html === null) {
  fail("dist/index.html is missing — run `npm run build:pwa` first (the PWA target; the APK builds into dist-app).");
} else {
  if (html.length < 1000) fail(`dist/index.html looks truncated (${html.length} bytes).`);
  const manifestMatch = html.match(/<link[^>]*rel=["']manifest["'][^>]*>/i);
  if (!manifestMatch) fail("index.html has no <link rel=\"manifest\"> — the app is not installable.");
  else if (/href=["']\//.test(manifestMatch[0])) fail("manifest link uses an absolute path — it breaks when deployed under a sub-path. Use \"./manifest.webmanifest\".");
  if (!/<link[^>]*rel=["']apple-touch-icon["']/i.test(html)) notes.push("no apple-touch-icon link — iOS installs get a blank icon.");
  if (!/serviceWorker/.test(html)) fail("the bundle contains no service-worker registration — offline install support is dead.");
}

const manifestText = await readFile(path.join(dist, "manifest.webmanifest"), "utf8").catch(() => null);
if (manifestText === null) {
  fail("dist/manifest.webmanifest is missing — public/manifest.webmanifest must ship with the build.");
} else {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    fail(`manifest.webmanifest is not valid JSON: ${error.message}`);
  }
  if (manifest) {
    for (const key of ["name", "short_name", "start_url", "display"]) {
      if (!manifest[key]) fail(`manifest is missing "${key}".`);
    }
    for (const key of ["start_url", "scope"]) {
      if (manifest[key] && manifest[key].startsWith("/")) {
        fail(`manifest "${key}" is "${manifest[key]}" — absolute paths ignore the deploy sub-path. Use "./".`);
      }
    }
    if (!Array.isArray(manifest.icons) || manifest.icons.length === 0) {
      fail("manifest declares no icons — Chrome will not offer an install prompt.");
    } else {
      let maskable = false;
      for (const icon of manifest.icons) {
        const rel = String(icon.src ?? "").replace(/^\.?\//, "");
        const info = await fileInfo(rel);
        if (!info) { fail(`manifest icon "${icon.src}" is not in the build output.`); continue; }
        if (info.size === 0) { fail(`manifest icon "${icon.src}" is a 0-byte file — install/offline icons silently fail.`); continue; }
        if (/\.png$/i.test(rel)) {
          const buffer = await readFile(info.full).catch(() => null);
          const size = buffer && pngSize(buffer);
          if (!size) fail(`"${icon.src}" is not a readable PNG.`);
          else if (Math.min(size.width, size.height) < 192) fail(`"${icon.src}" is ${size.width}x${size.height} — Chrome needs at least 192x192.`);
        }
        if (/maskable/.test(String(icon.purpose ?? ""))) maskable = true;
      }
      if (!maskable) notes.push("no maskable icon — Android may crop the icon on the launcher.");
    }
  }
}

const worker = await fileInfo("sw.js");
if (!worker) fail("dist/sw.js is missing — the installed app has no offline shell.");
else if (worker.size === 0) fail("dist/sw.js is empty.");
else {
  const text = await readFile(worker.full, "utf8");
  if (!/addEventListener\(\s*["']fetch["']/.test(text)) fail("sw.js has no fetch handler — cached shell would never be served offline.");
  if (!/addEventListener\(\s*["']install["']/.test(text)) notes.push("sw.js has no install handler — first launch will not precache the shell.");
}

for (const note of notes) console.warn(`pwa-check · note: ${note}`);
if (problems.length) {
  for (const problem of problems) console.error(`pwa-check · ${problem}`);
  console.error(`prune/check-pwa-assets: ${problems.length} problem(s) in the PWA build.`);
  process.exit(1);
}
console.log("check-pwa-assets: manifest, icons and service worker all present and installable");
