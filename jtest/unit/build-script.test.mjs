// scripts/build.py and scripts/bump_version.py, run on temporary copies of the
// repository (never in the repository itself: its dist/ and manifest.json stay untouched).
import { after, before, suite, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../helpers/repo.mjs";

const PYTHON = process.env.PYTHON || "python3";
// Not copied: version control, dependencies, build output, editor data.
const NOT_COPIED = new Set([".git", ".claude", "node_modules", "dist"]);

const temporaryDirs = [];
function temporaryDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `smart-search-${label}-`));
  temporaryDirs.push(dir);
  return dir;
}
after(() => temporaryDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function python(args, cwd) {
  const result = spawnSync(PYTHON, args, { cwd, encoding: "utf8" });
  if (result.error) throw new Error(`${PYTHON} could not run (set PYTHON to the interpreter): ${result.error.message}`);
  return result;
}

/** Every entry of a zip file: name → text for text files, null for the others. */
function readZip(file) {
  const script = [
    "import json, sys, zipfile",
    "with zipfile.ZipFile(sys.argv[1]) as z:",
    "    print(json.dumps({n: (z.read(n).decode('utf-8') if n.endswith(('.html', '.js', '.mjs', '.json', '.css')) else None)",
    "                      for n in z.namelist()}))",
  ].join("\n");
  const result = python(["-I", "-c", script, file]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// --- What the packaged files reference ------------------------------------------------

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i; // http:, data:, moz-extension:, #anchor, //host

/** Resolves a reference made from `from` (a path inside the package); null for external URLs. */
function resolve(from, reference, { fromRoot = false } = {}) {
  const clean = reference.trim().replace(/[?#].*$/, "");
  if (!clean || EXTERNAL.test(reference.trim())) return null;
  if (clean.startsWith("/")) return path.posix.normalize(clean.slice(1));
  return path.posix.normalize(path.posix.join(fromRoot ? "" : path.posix.dirname(from), clean));
}

/** The files a manifest references: background, options and action pages, icons. */
function manifestReferences(manifest) {
  const found = [];
  const add = (value) => {
    if (typeof value === "string") found.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(add);
  };
  add(manifest.background?.page);
  add(manifest.background?.scripts);
  add(manifest.options_ui?.page);
  add(manifest.icons);
  for (const action of ["browser_action", "message_display_action", "compose_action"]) {
    add(manifest[action]?.default_popup);
    add(manifest[action]?.default_icon);
  }
  return found.map((reference) => resolve("manifest.json", reference, { fromRoot: true })).filter(Boolean);
}

function htmlReferences(file, source) {
  const found = [];
  for (const m of source.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) found.push(m[1]);
  for (const m of source.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) found.push(m[1]);
  return found.map((reference) => resolve(file, reference)).filter(Boolean);
}

function jsReferences(file, source) {
  // Comments out: JSDoc types like {import("../lib/indexer.js").IndexStatus} are not imports.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const relative = [];
  const fromRoot = [];
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?["']([^"']+)["']/g)) relative.push(m[1]);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) relative.push(m[1]);
  for (const m of code.matchAll(/new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)) relative.push(m[1]);
  for (const m of code.matchAll(/\bruntime\.getURL\(\s*["']([^"']+)["']\s*\)/g)) fromRoot.push(m[1]);
  return [
    ...relative.filter((r) => r.startsWith("./") || r.startsWith("../") || r.startsWith("/")).map((r) => resolve(file, r)),
    ...fromRoot.map((r) => resolve(file, r, { fromRoot: true })),
  ].filter(Boolean);
}

function cssReferences(file, source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = [];
  for (const m of code.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/gi)) found.push(m[1]);
  for (const m of code.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) found.push(m[1]);
  return found.map((reference) => resolve(file, reference)).filter(Boolean);
}

/** Follows the references from the manifest, through HTML, JS and CSS files. Returns [file, referencedBy] pairs. */
function allReferences(files) {
  const manifest = JSON.parse(files["manifest.json"]);
  const queue = manifestReferences(manifest).map((file) => [file, "manifest.json"]);
  const seen = new Map();
  while (queue.length) {
    const [file, by] = queue.shift();
    if (seen.has(file)) continue;
    seen.set(file, by);
    const source = files[file];
    if (typeof source !== "string") continue;
    const next = file.endsWith(".html") ? htmlReferences(file, source)
      : /\.m?js$/.test(file) ? jsReferences(file, source)
        : file.endsWith(".css") ? cssReferences(file, source) : [];
    queue.push(...next.map((reference) => [reference, file]));
  }
  return seen;
}

// --- build.py -----------------------------------------------------------------------------

suite("scripts/build.py", () => {
  let copy;
  let manifest;
  let files;
  let build;

  before(() => {
    copy = temporaryDir("build");
    fs.cpSync(REPO_ROOT, copy, { recursive: true, filter: (source) => !NOT_COPIED.has(path.basename(source)) });
    manifest = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json"), "utf8"));
    build = python(["scripts/build.py", "--repo", "owner/name"], copy);
  });

  test("builds the two .xpi files and updates.json into dist/ of the copy", () => {
    assert.equal(build.status, 0, build.stderr);
    const xpi = path.join(copy, "dist", `smart-search-${manifest.version}.xpi`);
    assert.ok(fs.existsSync(xpi), `${xpi} exists`);
    assert.deepEqual(fs.readdirSync(path.join(copy, "dist")).sort(),
      [`smart-search-${manifest.version}-atn.xpi`, `smart-search-${manifest.version}.xpi`, "updates.json"]);
    files = readZip(xpi);
    assert.ok(Object.keys(files).length > 0);
  });

  test("updates.json points to the GitHub release of this version", () => {
    const updates = JSON.parse(fs.readFileSync(path.join(copy, "dist", "updates.json"), "utf8"));
    const gecko = manifest.browser_specific_settings.gecko;
    assert.deepEqual(updates, {
      addons: {
        [gecko.id]: {
          updates: [{
            version: manifest.version,
            update_link: `https://github.com/owner/name/releases/download/v${manifest.version}/smart-search-${manifest.version}.xpi`,
            applications: { gecko: { strict_min_version: gecko.strict_min_version } },
          }],
        },
      },
    });
  });

  test("the package has the manifest at its root, the same as the repository's", () => {
    assert.ok(files, "the build worked");
    assert.deepEqual(JSON.parse(files["manifest.json"]), manifest);
  });

  test("every file the extension references is in the package", () => {
    assert.ok(files, "the build worked");
    const references = allReferences(files);
    assert.ok(references.has(resolve("manifest.json", manifest.background.page, { fromRoot: true })), "the background page");
    const missing = [...references].filter(([file]) => !(file in files)).map(([file, by]) => `${file} (referenced by ${by})`);
    assert.deepEqual(missing, []);
  });

  test("the scan reaches every packaged page and script (it does not miss a way of loading files)", () => {
    assert.ok(files, "the build worked");
    const references = allReferences(files);
    const unreached = Object.keys(files).filter((file) => /\.(?:html|m?js|css)$/.test(file) && !references.has(file));
    assert.deepEqual(unreached, []);
  });

  test("no tests, tooling or build output in the package", () => {
    assert.ok(files, "the build worked");
    const extra = Object.keys(files).filter((file) => /^(?:jtest|scripts|dist|\.github|\.git)\/|node_modules\/|\.test\.m?js$/.test(file));
    assert.deepEqual(extra, []);
  });

  test("the package for addons.thunderbird.net: the same files, the manifest without update_url", () => {
    assert.ok(files, "the build worked");
    const atn = readZip(path.join(copy, "dist", `smart-search-${manifest.version}-atn.xpi`));
    assert.deepEqual(Object.keys(atn).sort(), Object.keys(files).sort());
    for (const [name, content] of Object.entries(atn)) if (name !== "manifest.json") assert.equal(content, files[name], name);
    const expected = structuredClone(manifest);
    delete expected.browser_specific_settings.gecko.update_url;
    assert.deepEqual(JSON.parse(atn["manifest.json"]), expected, "addons.thunderbird.net refuses update_url");
    assert.ok(manifest.browser_specific_settings.gecko.update_url, "the GitHub package keeps it");
  });

  test("the icons are in the package, each a PNG of the size its key declares (as addons.thunderbird.net checks)", () => {
    assert.ok(files, "the build worked");
    const xpi = path.join(copy, "dist", `smart-search-${manifest.version}.xpi`);
    const script = [
      "import json, struct, sys, zipfile",
      "with zipfile.ZipFile(sys.argv[1]) as z:",
      "    sizes = {}",
      "    for name in json.loads(sys.argv[2]):",
      "        data = z.read(name)",
      "        sizes[name] = list(struct.unpack('>II', data[16:24])) if data[:8] == b'\\x89PNG\\r\\n\\x1a\\n' else None",
      "    print(json.dumps(sizes))",
    ].join("\n");
    const icons = Object.entries(manifest.icons ?? {});
    assert.ok(icons.length > 0, "manifest.json has icons");
    const result = python(["-I", "-c", script, xpi, JSON.stringify(icons.map(([, file]) => file))]);
    assert.equal(result.status, 0, result.stderr);
    const sizes = JSON.parse(result.stdout);
    for (const [size, file] of icons) assert.deepEqual(sizes[file], [Number(size), Number(size)], `${file} (key ${size})`);
    assert.ok(manifest.browser_action.default_icon in files, "the toolbar icon");
  });

  test("strict_min_version is a version addons.thunderbird.net knows (X.0, or a listed point release)", () => {
    // https://addons.thunderbird.net/thunderbird/pages/appversions/ lists X.0 for every version and only a few point
    // releases (128.2.0, 115.10.0): 128.0.1 is refused ("cannot determine the minimum and maximum version").
    const LISTED_POINT_RELEASES = ["115.10.0", "128.2.0"];
    const min = manifest.browser_specific_settings.gecko.strict_min_version;
    assert.ok(/^\d+\.0$/.test(min) || LISTED_POINT_RELEASES.includes(min), min);
  });
});

// --- bump_version.py ----------------------------------------------------------------------

suite("scripts/bump_version.py", () => {
  let dir;
  let manifestPath;
  let original;
  let current;
  const bump = (...args) => python(["scripts/bump_version.py", ...args], dir);
  const read = () => fs.readFileSync(manifestPath, "utf8");

  before(() => {
    dir = temporaryDir("bump");
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.copyFileSync(path.join(REPO_ROOT, "scripts", "bump_version.py"), path.join(dir, "scripts", "bump_version.py"));
    manifestPath = path.join(dir, "manifest.json");
    fs.copyFileSync(path.join(REPO_ROOT, "manifest.json"), manifestPath);
    original = read();
    current = JSON.parse(original).version;
  });

  test("rejects the current version and lower ones, and changes nothing", () => {
    assert.notEqual(current, "0");
    for (const version of [current, "0"]) {
      const result = bump(version);
      assert.notEqual(result.status, 0, version);
      assert.match(result.stderr, /not higher/, version);
      assert.equal(read(), original);
    }
  });

  test("rejects invalid versions and a missing argument", () => {
    for (const version of ["1.02", "v1.0", "1.2.3.4.5", "1..2", "", "1.0-beta"]) {
      const result = bump(version);
      assert.notEqual(result.status, 0, JSON.stringify(version));
      assert.match(result.stderr, /Invalid version/, JSON.stringify(version));
    }
    assert.notEqual(bump().status, 0);
    assert.equal(read(), original);
  });

  test("writes a higher version, changing only the version", () => {
    const parts = current.split(".").map(Number);
    parts[parts.length - 1]++;
    const higher = parts.join(".");
    const result = bump(higher);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read(), original.replace(`"version": "${current}"`, `"version": "${higher}"`));
    assert.equal(JSON.parse(read()).version, higher);
    assert.match(bump(higher).stderr, /not higher/, "the same version again is refused");
    const major = String(Number(current.split(".")[0]) + 1);
    assert.equal(bump(major).status, 0, "fewer numbers, higher version");
    assert.equal(JSON.parse(read()).version, major);
  });
});
