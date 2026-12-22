#!/usr/bin/env node
// Fail when compile output lands in a source tree, or when ignored build files are tracked.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = join(ROOT, "packages");
function walk(dir, files = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(path, files);
		} else if (entry.isFile()) {
			files.push(path);
		}
	}
	return files;
}

function sourceArtifacts() {
	const hits = [];
	if (!existsSync(PACKAGES)) {
		return hits;
	}
	for (const name of readdirSync(PACKAGES)) {
		const src = join(PACKAGES, name, "src");
		if (!existsSync(src) || !statSync(src).isDirectory()) {
			continue;
		}
		const files = walk(src);
		const present = new Set(files);
		for (const file of files) {
			const rel = relative(ROOT, file);
			if (file.endsWith(".js.map") || file.endsWith(".mjs") || file.endsWith(".js")) {
				hits.push(rel);
				continue;
			}
			if (file.endsWith(".d.ts")) {
				const sibling = file.slice(0, -".d.ts".length) + ".ts";
				if (present.has(sibling)) {
					hits.push(rel);
				}
			}
		}
	}
	return hits;
}

function trackedBuildOutputs() {
	const listed = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
	const tracked = listed.split("\0").filter(Boolean);
	return tracked.filter((file) => {
		if (/^packages\/[^/]+\/resources\/[^/]+\.js(\.map)?$/.test(file)) {
			return true;
		}
		if (file === "packages/comonad-plugin-math/resources/katex.min.css") {
			return true;
		}
		if (file.startsWith("packages/comonad-plugin-math/resources/fonts/")) {
			return true;
		}
		if (/^packages\/[^/]+\/(dist|out)\//.test(file)) {
			return true;
		}
		if (file.startsWith("packages/comonad/packages/")) {
			return true;
		}
		return false;
	});
}

const sourceHits = sourceArtifacts();
const trackedHits = trackedBuildOutputs();

if (sourceHits.length === 0 && trackedHits.length === 0) {
	console.log("source artifacts: clean");
	process.exit(0);
}

if (sourceHits.length > 0) {
	console.error("error: compile output found under packages/*/src:");
	for (const file of sourceHits) {
		console.error(`  ${file}`);
	}
}
if (trackedHits.length > 0) {
	console.error("error: ignored build output is tracked:");
	for (const file of trackedHits) {
		console.error(`  ${file}`);
	}
}
process.exit(1);
