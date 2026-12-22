// SPDX-License-Identifier: AGPL-3.0-only
const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

async function main() {
	const context = await esbuild.context({
		bundle: true,
		format: 'cjs',
		platform: 'node',
		target: 'ES2022',
		entryPoints: {
			extension: 'src/extension.ts',
			index: 'src/index.ts',
		},
		outdir: 'dist',
		external: ['vscode'],
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		logLevel: 'silent',
	});
	if (watch) {
		await context.watch();
	} else {
		await context.rebuild();
		await context.dispose();
	}

	const webview = await esbuild.context({
		entryPoints: ['src/webview/model-settings.ts'],
		outfile: 'resources/model-settings.js',
		bundle: true,
		format: 'iife',
		platform: 'browser',
		target: 'es2022',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		logLevel: 'silent',
	});
	if (watch) {
		await webview.watch();
	} else {
		await webview.rebuild();
		await webview.dispose();
	}
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
