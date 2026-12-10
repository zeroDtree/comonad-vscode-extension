#!/usr/bin/env bash
# Prepare a Comonad release: bump versions, sync snippets, update CHANGELOG,
# and commit the release preparation. Tagging and publishing are separate.
#
# Run `scripts/bump-version.sh --help` for options.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BRANCH="main"
TARGET=""
NOTES=""
LOCAL_TARGET=""
ASSUME_YES=0
DRY_RUN=0
NO_CHANGELOG=0
NO_COMMIT=0

usage() {
	cat <<'EOF'
Prepare a Comonad release.

Usage:
  scripts/bump-version.sh <patch|minor|major|x.y.z> [options]

What it does:
  1. checks the branch is clean and not behind origin
  2. bumps packages/comonad/package.json, the root package and the extension pack
  3. syncs the versioned VSIX name in README.md and the docs landing pages
  4. prepends a CHANGELOG.md section
  5. commits "release: x.y.z"

It does not build, tag or push. Run scripts/auto_publish.sh next.

Options:
  -y, --yes          do not ask for confirmation
      --dry-run      print the plan and exit; change nothing
      --notes TEXT   changelog bullets (default: commit subjects since the last tag)
      --no-changelog do not edit CHANGELOG.md
      --no-commit    write the files but do not commit
      --branch NAME  release branch (default: main)
      --local TARGET also bump comonad-local (patch|minor|major|x.y.z)
  -h, --help         show this help

Examples:
  scripts/bump-version.sh patch --dry-run
  scripts/bump-version.sh minor --notes "Add the new tool; fix the parser" --yes
  scripts/bump-version.sh minor --local patch

Requires git, node and pnpm.
EOF
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '\n→ %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
	case "$1" in
		-y | --yes) ASSUME_YES=1 ;;
		--dry-run) DRY_RUN=1 ;;
		--no-changelog) NO_CHANGELOG=1 ;;
		--no-commit) NO_COMMIT=1 ;;
		--notes)
			[ $# -ge 2 ] || die "--notes needs a value"
			NOTES="$2"
			shift
			;;
		--branch)
			[ $# -ge 2 ] || die "--branch needs a value"
			BRANCH="$2"
			shift
			;;
		--local)
			[ $# -ge 2 ] || die "--local needs a value"
			LOCAL_TARGET="$2"
			shift
			;;
		-h | --help)
			usage
			exit 0
			;;
		-*)
			die "unknown option: $1"
			;;
		*)
			[ -z "$TARGET" ] || die "unexpected argument: $1"
			TARGET="$1"
			;;
	esac
	shift
done

[ -n "$TARGET" ] || {
	usage >&2
	exit 2
}

for cmd in git node pnpm; do
	command -v "$cmd" >/dev/null 2>&1 || die "$cmd is required"
done

info "Checking repository"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git repository"
CURRENT_BRANCH="$(git branch --show-current)"
[ "$CURRENT_BRANCH" = "$BRANCH" ] || die "must be on $BRANCH (current: $CURRENT_BRANCH)"
[ -z "$(git status --porcelain)" ] || die "working tree is not clean; commit or stash first"

git fetch --quiet origin "$BRANCH" --tags || die "git fetch origin $BRANCH failed"
git rev-parse --verify "origin/$BRANCH" >/dev/null 2>&1 || die "origin/$BRANCH not found"
git merge-base --is-ancestor "origin/$BRANCH" HEAD || \
	die "local $BRANCH is behind origin/$BRANCH; pull or rebase first"

json_version() {
	node -p "require('./$1').version"
}

OLD_VERSION="$(json_version packages/comonad/package.json)"
ROOT_VERSION="$(json_version package.json)"
PACK_VERSION="$(json_version packaging/comonad-extension-pack/package.json)"

[ "$ROOT_VERSION" = "$OLD_VERSION" ] || \
	die "package.json is $ROOT_VERSION but packages/comonad/package.json is $OLD_VERSION; align them first"
[ "$PACK_VERSION" = "$OLD_VERSION" ] || \
	die "packaging/comonad-extension-pack/package.json is $PACK_VERSION but packages/comonad/package.json is $OLD_VERSION; align them first"

bump_semver() {
	node -e '
		const [kind, current] = process.argv.slice(1);
		const [major, minor, patch] = current.split(".").map(Number);
		if (kind === "patch") console.log(`${major}.${minor}.${patch + 1}`);
		else if (kind === "minor") console.log(`${major}.${minor + 1}.0`);
		else console.log(`${major + 1}.0.0`);
	' "$1" "$2"
}

version_gt() {
	node -e '
		const [a, b] = process.argv.slice(1).map(v => v.split(".").map(Number));
		const gt = a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
		process.exit(gt ? 0 : 1);
	' "$1" "$2"
}

case "$TARGET" in
	patch | minor | major)
		NEW_VERSION="$(bump_semver "$TARGET" "$OLD_VERSION")"
		;;
	*)
		NEW_VERSION="${TARGET#v}"
		node -e 'if (/^\d+\.\d+\.\d+$/.test(process.argv[1]) === false) process.exit(1)' "$NEW_VERSION" || \
			die "version must be patch, minor, major or x.y.z"
		;;
esac
version_gt "$NEW_VERSION" "$OLD_VERSION" || die "$NEW_VERSION must be greater than $OLD_VERSION"

LOCAL_OLD_VERSION=""
LOCAL_NEW_VERSION=""
if [ -n "$LOCAL_TARGET" ]; then
	LOCAL_OLD_VERSION="$(json_version packages/comonad-local/package.json)"
	case "$LOCAL_TARGET" in
		patch | minor | major)
			LOCAL_NEW_VERSION="$(bump_semver "$LOCAL_TARGET" "$LOCAL_OLD_VERSION")"
			;;
		*)
			LOCAL_NEW_VERSION="${LOCAL_TARGET#v}"
			node -e 'if (/^\d+\.\d+\.\d+$/.test(process.argv[1]) === false) process.exit(1)' "$LOCAL_NEW_VERSION" || \
				die "--local must be patch, minor, major or x.y.z"
			;;
	esac
	version_gt "$LOCAL_NEW_VERSION" "$LOCAL_OLD_VERSION" || \
		die "local version $LOCAL_NEW_VERSION must be greater than $LOCAL_OLD_VERSION"
fi

TAG="v$NEW_VERSION"
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
	die "tag $TAG already exists"
fi
REMOTE_TAG="$(git ls-remote --tags origin "refs/tags/$TAG")"
[ -z "$REMOTE_TAG" ] || die "tag $TAG already exists on origin"

LAST_TAG="$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true)"
if [ -n "$NOTES" ]; then
	RELEASE_NOTES="$NOTES"
elif [ -n "$LAST_TAG" ]; then
	[ "$(git rev-list --count "$LAST_TAG"..HEAD)" -gt 0 ] || \
		die "no commits since $LAST_TAG; pass --notes to prepare a metadata-only release"
	RELEASE_NOTES="$(git log --no-merges --max-count=50 --pretty='- %s' "$LAST_TAG"..HEAD)"
else
	RELEASE_NOTES="$(git log --no-merges --max-count=20 --pretty='- %s' HEAD)"
fi
[ -n "$RELEASE_NOTES" ] || RELEASE_NOTES="- Maintenance release."

if [ -n "$LOCAL_NEW_VERSION" ]; then
	LOCAL_LINE="  local:       $LOCAL_OLD_VERSION -> $LOCAL_NEW_VERSION"
else
	LOCAL_LINE="  local:       unchanged"
fi

cat <<EOF

Release plan
  branch:      $BRANCH
  version:     $OLD_VERSION -> $NEW_VERSION
  tag:         $TAG
  snippets:    README.md, docs/index.md, docs/zh/index.md
  changelog:   $([ "$NO_CHANGELOG" = 1 ] && echo "skipped" || echo "CHANGELOG.md")
$LOCAL_LINE
  changes:
$(printf '%s\n' "$RELEASE_NOTES" | sed 's/^/    /')

EOF

if [ "$DRY_RUN" = 1 ]; then
	info "Dry run: nothing changed, nothing committed"
	exit 0
fi

if [ "$ASSUME_YES" != 1 ]; then
	printf 'Continue? [y/N] '
	read -r ANSWER
	case "$ANSWER" in
		y | Y | yes | YES) ;;
		*)
			echo "Aborted."
			exit 1
			;;
	esac
fi

info "Bumping $OLD_VERSION -> $NEW_VERSION"
OLD_VERSION="$OLD_VERSION" NEW_VERSION="$NEW_VERSION" \
LOCAL_OLD_VERSION="$LOCAL_OLD_VERSION" LOCAL_NEW_VERSION="$LOCAL_NEW_VERSION" \
node <<'NODE'
const fs = require("fs");

function bump(file, expected, nextVersion) {
	const text = fs.readFileSync(file, "utf8");
	const match = text.match(/"version"\s*:\s*"([^"]+)"/);
	if (!match) throw new Error(`${file}: no version field`);
	if (match[1] !== expected) throw new Error(`${file}: expected ${expected}, found ${match[1]}`);
	fs.writeFileSync(file, text.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${nextVersion}"`));
}

bump("packages/comonad/package.json", process.env.OLD_VERSION, process.env.NEW_VERSION);
bump("package.json", process.env.OLD_VERSION, process.env.NEW_VERSION);
bump("packaging/comonad-extension-pack/package.json", process.env.OLD_VERSION, process.env.NEW_VERSION);
if (process.env.LOCAL_NEW_VERSION) {
	bump("packages/comonad-local/package.json", process.env.LOCAL_OLD_VERSION, process.env.LOCAL_NEW_VERSION);
}

const main = JSON.parse(fs.readFileSync("packages/comonad/package.json", "utf8"));
const root = JSON.parse(fs.readFileSync("package.json", "utf8"));
const pack = JSON.parse(fs.readFileSync("packaging/comonad-extension-pack/package.json", "utf8"));
if (main.version !== process.env.NEW_VERSION || root.version !== process.env.NEW_VERSION || pack.version !== process.env.NEW_VERSION) {
	throw new Error("version validation failed");
}
if (process.env.LOCAL_NEW_VERSION) {
	const local = JSON.parse(fs.readFileSync("packages/comonad-local/package.json", "utf8"));
	if (local.version !== process.env.LOCAL_NEW_VERSION) {
		throw new Error("local version validation failed");
	}
}
NODE

info "Syncing versioned install snippets"
node scripts/sync-vsix-version.mjs

if [ "$NO_CHANGELOG" != 1 ]; then
	[ -f CHANGELOG.md ] || die "CHANGELOG.md not found"
	info "Updating CHANGELOG.md"
	NEW_VERSION="$NEW_VERSION" RELEASE_DATE="$(date -u +%F)" RELEASE_NOTES="$RELEASE_NOTES" node <<'NODE'
const fs = require("fs");
const version = process.env.NEW_VERSION;
const date = process.env.RELEASE_DATE;
const notes = (process.env.RELEASE_NOTES || "").trim();

const text = fs.readFileSync("CHANGELOG.md", "utf8");
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
if (new RegExp(`^## \\[${escaped}\\]`, "m").test(text)) {
	console.error(`CHANGELOG.md already has a ${version} section`);
	process.exit(1);
}

const lines = text.split("\n");
const index = lines.findIndex(line => line.startsWith("## ["));
const section = [`## [${version}] — ${date}`, "", ...notes.split("\n"), ""];
if (index === -1) {
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	lines.push("", ...section);
} else {
	const lead = index > 0 && lines[index - 1].trim() !== "" ? [""] : [];
	lines.splice(index, 0, ...lead, ...section);
}
fs.writeFileSync("CHANGELOG.md", `${lines.join("\n").replace(/\n+$/, "")}\n`);
NODE
fi

node scripts/sync-vsix-version.mjs --check
git diff --check || die "diff has whitespace errors"

FILES=(
	packages/comonad/package.json
	package.json
	packaging/comonad-extension-pack/package.json
	README.md
	docs/index.md
	docs/zh/index.md
)
[ "$NO_CHANGELOG" = 1 ] || FILES+=(CHANGELOG.md)
[ -z "$LOCAL_NEW_VERSION" ] || FILES+=(packages/comonad-local/package.json)

if [ "$NO_COMMIT" = 1 ]; then
	info "Version files written (not committed)"
	printf '  %s\n' "${FILES[@]}"
	echo "Commit them, then run scripts/auto_publish.sh."
	exit 0
fi

info "Committing the release preparation"
git add "${FILES[@]}"
git commit -m "release: $NEW_VERSION" || die "git commit failed; inspect git status"

info "Prepared $TAG"
echo "Next: scripts/auto_publish.sh"
echo "  or: pnpm release:publish"
