#!/usr/bin/env bash
# Rebuild the Comonad monorepo and install both VSIXs into VS Code.
#
# Usage:
#   ./scripts/reinstall.sh              build, package and install
#   ./scripts/reinstall.sh --build-only build and package, but do not install
#
# Environment:
#   CODE_CMD=code-insiders   the VS Code CLI to install into (default: auto-detect)
#   VSCE_VERSION=4.1.1       the @vscode/vsce version used to package

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUILD_ONLY=0
for arg in "$@"; do
	case "$arg" in
		--build-only) BUILD_ONLY=1 ;;
		-h | --help)
			sed -n '1,18p' "$0"
			exit 0
			;;
		*)
			echo "Unknown argument: $arg" >&2
			exit 2
			;;
	esac
done

command -v node >/dev/null 2>&1 || { echo "node is required (Node 22 or newer)." >&2; exit 1; }
command -v pnpm >/dev/null 2>&1 || { echo "pnpm is required." >&2; exit 1; }

if [ ! -d node_modules ]; then
	echo "→ Installing dependencies"
	pnpm install
fi

VERSION="$(node -p "require('./packages/comonad/package.json').version")"
LOCAL_VERSION="$(node -p "require('./packages/comonad-local/package.json').version")"
[ "$LOCAL_VERSION" = "$VERSION" ] || {
	echo "comonad-local is $LOCAL_VERSION but comonad is $VERSION; align them before packaging." >&2
	exit 1
}
VSCE_VERSION="${VSCE_VERSION:-4.1.1}"
MAIN_VSIX="$ROOT/comonad-$VERSION.vsix"
LOCAL_VSIX="$ROOT/comonad-local-$LOCAL_VERSION.vsix"

echo "→ Building Comonad $VERSION and comonad-local $LOCAL_VERSION"
pnpm -r --if-present build

rm -f "$MAIN_VSIX" "$LOCAL_VSIX"
# pnpm 11 blocks dependency install scripts unless they are allowlisted and asks
# interactively which ones to run. @vscode/vsce-sign is the only vsce dependency
# with an install script; it only fetches signing binaries, so allowing it keeps
# packaging non-interactive.
VSCE_DLX=(pnpm dlx --allow-build=@vscode/vsce-sign "@vscode/vsce@$VSCE_VERSION")
(cd "$ROOT/packages/comonad" && "${VSCE_DLX[@]}" package --no-dependencies --out "$MAIN_VSIX")
(cd "$ROOT/packages/comonad-local" && "${VSCE_DLX[@]}" package --no-dependencies --out "$LOCAL_VSIX")

for file in "$MAIN_VSIX" "$LOCAL_VSIX"; do
	if [ ! -f "$file" ]; then
		echo "Packaging failed: $file was not created." >&2
		exit 1
	fi
done

if [ "$BUILD_ONLY" = 1 ]; then
	echo "→ Built $MAIN_VSIX and $LOCAL_VSIX (not installed)"
	exit 0
fi

if [ -n "${CODE_CMD:-}" ]; then
	CODE="$CODE_CMD"
else
	CODE=""
	for candidate in code code-insiders cursor; do
		if command -v "$candidate" >/dev/null 2>&1; then
			CODE="$candidate"
			break
		fi
	done
fi
if [ -z "$CODE" ]; then
	echo "No VS Code CLI found. Set CODE_CMD=code (or code-insiders, cursor)." >&2
	exit 1
fi

echo "→ Installing both VSIXs into $CODE (local machine)"
"$CODE" --install-extension "$MAIN_VSIX" --force
"$CODE" --install-extension "$LOCAL_VSIX" --force

echo "→ Installed:"
"$CODE" --list-extensions --show-versions | grep -iE '^zerodtree\.comonad(-local)?@' || true
echo
echo "Reload VS Code (Developer: Reload Window). For a remote window, install the VSIXs through the Remote Extensions view so each half lands on its correct host."
