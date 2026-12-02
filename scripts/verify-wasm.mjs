#!/usr/bin/env node
/**
 * Guard the contract between the vendored Relate WASM bundle and
 * `src/opfs-shim.ts`.
 *
 * The shim is not an adapter we control on both sides: it implements a browser
 * API that the *upstream* `js/opfs.js` snippet calls, and that snippet is
 * regenerated whenever the bundle is rebuilt. If upstream adds a call, renames
 * a function, or changes the slot layout, the shim keeps compiling and breaks
 * at runtime — inside a Durable Object, on a live graph.
 *
 * This script makes that coupling loud. It fails when:
 *
 *   1. a vendored file's bytes differ from the recorded manifest,
 *   2. the snippet's exports or browser-API surface drift from what the shim
 *      implements,
 *   3. the engine patch (`patches/0001-relate-wasm-checkpoint.patch`) is not
 *      applied to the checkout the bundle was built from.
 *
 * Usage:
 *   node scripts/verify-wasm.mjs            # check
 *   node scripts/verify-wasm.mjs --update   # re-record the manifest after review
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const VENDOR = path.join(ROOT, "src", "relate-wasm");
const MANIFEST = path.join(VENDOR, "MANIFEST.json");
const RELATE = path.join(ROOT, "relate");
const UPDATE = process.argv.includes("--update");

/**
 * The browser surface `opfs.js` is allowed to use. The shim implements exactly
 * these; anything new here is a change the shim must grow a method for.
 */
const BROWSER_API = [
  "navigator.storage.getDirectory",
  "getDirectoryHandle",
  "getFileHandle",
  "createSyncAccessHandle",
];

/** Methods `opfs.js` calls on the sync access handle. */
const HANDLE_METHODS = ["getSize", "read", "write", "truncate", "flush", "close"];

/** Functions `opfs.js` must export: the ones Rust binds to. */
const SNIPPET_EXPORTS = [
  "OPFS_SLOT_COUNT",
  "prepareOpfs",
  "slotSize",
  "slotTruncate",
  "slotFlush",
  "slotClose",
  "slotRead",
  "slotWrite",
];

/** Names the shim defines, as spelled in `src/opfs-shim.ts`. */
const SHIM_METHODS = ["getSize", "read", "write", "truncate", "flush", "close"];

const problems = [];
const fail = (message) => problems.push(message);
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const findSnippet = () => {
  const dir = path.join(VENDOR, "snippets");
  if (!existsSync(dir)) return undefined;
  for (const entry of readdirSync(dir)) {
    const candidate = path.join(dir, entry, "js", "opfs.js");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
};

const vendoredFiles = () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name !== "MANIFEST.json") files.push(path.relative(VENDOR, full));
    }
  };
  walk(VENDOR);
  return files.sort();
};

// --- 1. the bundle is the bundle we recorded ---------------------------------
function checkManifest() {
  const files = vendoredFiles();
  const actual = Object.fromEntries(
    files.map((file) => [file, sha256(readFileSync(path.join(VENDOR, file)))]),
  );

  if (UPDATE || !existsSync(MANIFEST)) {
    const pkg = JSON.parse(readFileSync(path.join(RELATE, "surfaces/relate-wasm/pkg/package.json"), "utf8"));
    const commit = (() => {
      // `.git/HEAD` is usually a symbolic ref (`ref: refs/heads/main`), so it
      // has to be dereferenced before it means anything.
      try {
        const head = readFileSync(path.join(RELATE, ".git", "HEAD"), "utf8").trim();
        if (/^[0-9a-f]{40}$/.test(head)) return head;
        const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
        if (!ref) return undefined;
        return readFileSync(path.join(RELATE, ".git", ref), "utf8").trim();
      } catch {
        return undefined;
      }
    })();
    const manifest = {
      // Bumped by hand whenever the *contract* below changes, so a reviewer
      // can tell a re-vendor from a shape change.
      contractVersion: 2,
      package: pkg.name,
      version: pkg.version,
      relateCommit: commit ?? null,
      snippet: path.relative(VENDOR, findSnippet() ?? ""),
      files: actual,
    };
    writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`wrote ${path.relative(ROOT, MANIFEST)}`);
    return;
  }

  const recorded = JSON.parse(readFileSync(MANIFEST, "utf8"));
  for (const [file, hash] of Object.entries(actual)) {
    if (!(file in recorded.files)) fail(`new vendored file not in manifest: ${file}`);
    else if (recorded.files[file] !== hash) fail(`changed since manifest: ${file}`);
  }
  for (const file of Object.keys(recorded.files)) {
    if (!(file in actual)) fail(`vendored file missing: ${file}`);
  }
  if (!problems.length) {
    console.log(`  bundle   ${recorded.package}@${recorded.version} (contract v${recorded.contractVersion})`);
    if (recorded.relateCommit) console.log(`  commit   ${recorded.relateCommit.slice(0, 12)}`);
  }
}

// --- 2. the snippet still asks for what the shim provides -------------------
function checkContract() {
  const snippetPath = findSnippet();
  if (!snippetPath) {
    fail("no snippets/*/js/opfs.js found — the vendored bundle is incomplete");
    return;
  }
  const snippet = readFileSync(snippetPath, "utf8");

  const exported = new Set(
    [...snippet.matchAll(/export\s+(?:async\s+)?(?:function|const|let)\s+([A-Za-z0-9_]+)/g)].map(
      (m) => m[1],
    ),
  );
  for (const name of SNIPPET_EXPORTS) {
    if (!exported.has(name)) {
      fail(`opfs.js no longer exports ${name} — the Rust binding and the shim both assume it`);
    }
  }

  // Browser APIs: `navigator.storage.getDirectory` appears as a chain.
  const usesStorage = /navigator\s*\.\s*storage\s*\.\s*getDirectory/.test(snippet);
  if (!usesStorage) fail("opfs.js no longer calls navigator.storage.getDirectory");
  for (const api of BROWSER_API.slice(1)) {
    if (!new RegExp(`\\.${api}\\s*\\(`).test(snippet)) {
      fail(`opfs.js no longer calls ${api}() — the shim implements it for a reason`);
    }
  }
  for (const method of HANDLE_METHODS) {
    if (!new RegExp(`\\.${method}\\s*\\(`).test(snippet)) {
      fail(`opfs.js no longer calls ${method}() on the access handle`);
    }
  }

  // The slot naming the shim relies on when resolving catalog entries.
  if (!/['"]slot-['"]/.test(snippet) && !/slot-/.test(snippet)) {
    fail("opfs.js no longer names files 'slot-NN' — src/catalog.ts resolves catalog slots by that path");
  }
  if (!/['"]catalog['"]/.test(snippet)) {
    fail("opfs.js no longer names the catalog file 'catalog'");
  }

  const shim = readFileSync(path.join(ROOT, "src", "opfs-shim.ts"), "utf8");
  for (const method of SHIM_METHODS) {
    if (!new RegExp(`\\b${method}\\s*\\(`).test(shim)) {
      fail(`src/opfs-shim.ts does not implement ${method}() — the snippet calls it`);
    }
  }
  if (!/Symbol\.hasInstance/.test(shim)) {
    fail("src/opfs-shim.ts lost its DedicatedWorkerGlobalScope predicate — opfs.js refuses to run without it");
  }
  if (!problems.length) console.log(`  contract ${SNIPPET_EXPORTS.length} exports, ${HANDLE_METHODS.length} handle methods`);
}

// --- 3. the engine patches are applied --------------------------------------

/**
 * Each patch the bundle carries: the file it must touch in the relate
 * checkout, the source fact that proves it is applied, and the vendored
 * declaration that proves the bundle was rebuilt after it. A patch that is
 * written down but not in the bundle is a runtime failure waiting for the
 * first caller, so the two halves are checked together.
 */
const PATCHES = [
  {
    file: "patches/0001-relate-wasm-checkpoint.patch",
    source: "surfaces/relate-wasm/src/bindings.rs",
    applied: /pub fn checkpoint\(&self\)/,
    missing: "`pub fn checkpoint`",
    where: "types",
    declaration: /checkpoint\s*\(\s*\)/,
    declared: "checkpoint()",
  },
  {
    file: "patches/0002-relate-wasm-statement-deadline.patch",
    source: "relate/relate-core/src/deadline.rs",
    applied: /pub fn install_wasm_clock/,
    missing: "`pub fn install_wasm_clock`",
    where: "types",
    declaration: /set_statement_timeout\s*\(/,
    declared: "set_statement_timeout()",
  },
  {
    file: "patches/0003-relate-wasm-error-classification.patch",
    source: "relate/relate/src/binding.rs",
    applied: /fn error_envelope\(error: &Error\)/,
    missing: "`fn error_envelope(&Error)`",
    // The classification rides the JSON envelope, so it lives in the wasm
    // data section rather than the .d.ts — prove it from the binary.
    where: "wasm",
    declaration: /errorCode/,
    declared: "the classified error envelope",
  },
  {
    file: "patches/0004-relate-wasm-managed-transactions.patch",
    source: "surfaces/relate-wasm/src/bindings.rs",
    applied: /pub fn tx_begin\(&mut self/,
    missing: "`pub fn tx_begin`",
    where: "types",
    declaration: /tx_begin\s*\(/,
    declared: "tx_begin()",
  },
];

function checkPatch() {
  if (!existsSync(RELATE)) {
    fail("relate checkout missing — cannot confirm the engine patches are applied");
    return;
  }
  const declarations = readFileSync(path.join(VENDOR, "relate.d.ts"), "utf8");
  const wasm = readFileSync(path.join(VENDOR, "relate_bg.wasm"));
  for (const patch of PATCHES) {
    if (!existsSync(path.join(ROOT, patch.file))) {
      fail(`${patch.file} is missing — the patch must be reproducible`);
      continue;
    }
    const file = path.join(RELATE, patch.source);
    if (!existsSync(file)) {
      fail(`${patch.source} is missing from the relate checkout`);
      continue;
    }
    if (!patch.applied.test(readFileSync(file, "utf8"))) {
      fail(
        `${patch.source} is missing ${patch.missing} — apply ${path.basename(patch.file)}, ` +
          "then rebuild the bundle",
      );
      continue;
    }
    const present =
      patch.where === "wasm"
        ? wasm.includes(Buffer.from(patch.declaration.source))
        : patch.declaration.test(declarations);
    if (!present) {
      fail(`the vendored bundle has no ${patch.declared} — it predates ${path.basename(patch.file)}`);
    }
  }
  if (!problems.length) console.log(`  patches  ${PATCHES.length} applied and present in the bundle`);
}

// --- run --------------------------------------------------------------------
console.log("verifying the vendored Relate bundle against the shim contract\n");
checkManifest();
if (!UPDATE) {
  checkContract();
  checkPatch();
}

if (problems.length) {
  console.error(`\n\x1b[31m${problems.length} problem(s):\x1b[0m`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(
    "\nIf the bundle was rebuilt on purpose: review the contract in docs/OPFS-SHIM.md,\n" +
      "adjust src/opfs-shim.ts / src/catalog.ts, then run\n" +
      "  node scripts/verify-wasm.mjs --update\n" +
      "and commit the new MANIFEST.json alongside the change.\n",
  );
  process.exit(1);
}

console.log("\n\x1b[32mok\x1b[0m — bundle, shim and engine patch agree");
