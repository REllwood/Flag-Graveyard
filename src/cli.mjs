#!/usr/bin/env node

import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { buildInventory, renderMarkdown } from "./analysis.mjs";
import { isSupportedSource, maxSourceSize, scanSource } from "./scanner.mjs";

const [command, snapshotPath, sourceRoot, ...options] = process.argv.slice(2);
const format =
  options.find((option) => option.startsWith("--format="))?.split("=")[1] ?? "json";
const strict = options.includes("--strict");
const unknownOptions = options.filter(
  (option) => option !== "--strict" && !option.startsWith("--format=")
);
// Dependency and generated folders are skipped wherever they appear. Names that
// can also hold real source, such as src/build, are skipped only at the root.
const skippedEverywhere = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo"
]);
const skippedAtRoot = new Set(["build", "out", "coverage"]);

function help() {
  console.log(`Flag Graveyard v0.1

Usage:
  node src/cli.mjs scan <provider-snapshot.json> <source-root> [--format=json|markdown] [--strict]

The scanner reads supported JavaScript and TypeScript files. It never changes
source or contacts a flag provider. --strict exits with status one when coverage
gaps remain.`);
}

async function collectFiles(root, skippedFolders, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((first, second) => first.name.localeCompare(second.name))) {
    const candidate = path.join(current, entry.name);
    const details = await lstat(candidate);
    if (details.isSymbolicLink()) continue;
    if (details.isDirectory()) {
      if (
        skippedEverywhere.has(entry.name) ||
        (current === root && skippedAtRoot.has(entry.name))
      ) {
        skippedFolders.push(path.relative(root, candidate));
        continue;
      }
      files.push(...(await collectFiles(root, skippedFolders, candidate)));
    } else if (details.isFile() && isSupportedSource(entry.name)) {
      files.push({ path: candidate, size: details.size });
    }
  }
  return files;
}

if (!command || command === "--help" || command === "-h") {
  help();
} else if (
  command !== "scan" ||
  !snapshotPath ||
  !sourceRoot ||
  !["json", "markdown"].includes(format) ||
  unknownOptions.length > 0
) {
  help();
  process.exitCode = 2;
} else {
  try {
    process.stderr.write("Loading provider snapshot…\n");
    const snapshot = JSON.parse(await readFile(path.resolve(snapshotPath), "utf8"));
    const root = path.resolve(sourceRoot);
    const skippedFolders = [];
    const files = await collectFiles(root, skippedFolders);
    process.stderr.write(`Scanning ${files.length} supported source file${files.length === 1 ? "" : "s"}…\n`);
    const results = [];
    for (const file of files) {
      const relative = path.relative(root, file.path);
      if (file.size > maxSourceSize) {
        const reason = "exceeds the 2 MB scan limit";
        process.stderr.write(`Skipping ${relative}: it ${reason}.\n`);
        results.push({
          references: [],
          dynamicReferences: [],
          skippedFiles: [{ file: relative, reason }]
        });
        continue;
      }
      results.push(scanSource(await readFile(file.path, "utf8"), relative));
    }
    process.stderr.write("Combining code references with snapshot evidence…\n");
    const inventory = buildInventory(snapshot, results, { skippedFolders });
    if (!inventory.ok) {
      inventory.issues.forEach((issue) => console.error(`- ${issue}`));
      throw new Error("The provider snapshot is invalid.");
    }
    console.log(
      format === "markdown"
        ? renderMarkdown(inventory)
        : JSON.stringify(inventory, null, 2)
    );
    process.exitCode =
      strict &&
      (inventory.dynamicReferences.length > 0 ||
        inventory.unknownCodeKeys.length > 0 ||
        inventory.skippedFiles.length > 0)
        ? 1
        : 0;
  } catch (error) {
    console.error(`Flag Graveyard failed: ${error.message}`);
    process.exitCode = 2;
  }
}
