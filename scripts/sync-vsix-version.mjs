#!/usr/bin/env node
// Keep the versioned VSIX name in install snippets in sync with package.json.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = [
	{ file: "README.md", count: 0 },
	{ file: "packages/comonad/README.md", count: 0 },
	{ file: "docs/index.md", count: 0 },
	{ file: "docs/zh/index.md", count: 0 },
];
const VSIX = /comonad-(\d+\.\d+\.\d+)\.vsix/g;
const CHECK = process.argv.includes("--check");
const UNKNOWN = process.argv.slice(2).filter((arg) => arg !== "--check");

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(1);
}

if (UNKNOWN.length > 0) fail(`unknown argument: ${UNKNOWN[0]}`);

const version = JSON.parse(readFileSync(join(ROOT, "packages", "comonad", "package.json"), "utf8")).version;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`package.json has an invalid version: ${version}`);

const files = TARGETS.map(({ file, count }) => {
	const path = join(ROOT, file);
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		fail(`${file} not found`);
	}
	const found = [...text.matchAll(VSIX)];
	if (found.length !== count) {
		fail(`${file}: expected ${count} versioned VSIX references, found ${found.length}`);
	}
	return { file, path, text, found, count };
});

const stale = files.filter(({ found }) => found.some((match) => match[1] !== version));

if (CHECK) {
	if (stale.length > 0) {
		for (const { file, found } of stale) {
			const current = [...new Set(found.map((match) => match[1]))].join(", ");
			console.error(`error: ${file} is at ${current}, expected ${version}`);
		}
		console.error("run: node scripts/sync-vsix-version.mjs");
		process.exit(1);
	}
	console.log(`versioned install snippets: ${version}`);
	process.exit(0);
}

for (const { file, path, text, found, count } of files) {
	if (!found.some((match) => match[1] !== version)) {
		console.log(`${file}: ${version} (${count})`);
		continue;
	}
	const current = [...new Set(found.map((match) => match[1]))].join(", ");
	writeFileSync(path, text.replace(VSIX, `comonad-${version}.vsix`));
	console.log(`${file}: ${current} -> ${version} (${count})`);
}
