#!/usr/bin/env node
// Remove packaged VSIX files from the repository root and package folders.
import { readdirSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set([".git", "node_modules", "pkgs"]);

function walk(dir, files = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(entry.name)) {
			continue;
		}
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(path, files);
		} else if (entry.isFile() && entry.name.endsWith(".vsix")) {
			files.push(path);
		}
	}
	return files;
}

const found = walk(ROOT).sort();
if (found.length === 0) {
	console.log("no vsix files");
	process.exit(0);
}

for (const file of found) {
	rmSync(file);
	console.log(`removed ${relative(ROOT, file)}`);
}
console.log(`removed ${found.length} vsix file${found.length === 1 ? "" : "s"}`);
