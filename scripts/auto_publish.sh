#!/usr/bin/env bash
# Publish an already-prepared Comonad release: validate the current version,
# build, tag, push, and optionally watch the publish workflow.
#
# Run `scripts/bump-version.sh` first to update versions, snippets and CHANGELOG.
# Run `scripts/auto_publish.sh --help` for options.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BRANCH="main"
ASSUME_YES=0
DRY_RUN=0
NO_PUSH=0
SKIP_CHECKS=0
NO_WATCH=0

usage() {
	cat <<'EOF'
Publish an already-prepared Comonad release.

Usage:
  scripts/auto_publish.sh [options]

Use scripts/bump-version.sh first. This script only publishes the current
version; it does not bump package versions, edit CHANGELOG, or create a release
commit.

What it does:
  1. checks the branch is clean and not behind origin
  2. validates packages/comonad, packages/comonad-local, root and extension pack versions
  3. validates the versioned VSIX install snippets and tag
  4. checks the Marketplace version
  5. runs the production build (typecheck + lint + esbuild)
  6. creates tag vx.y.z
  7. pushes main and the tag
  8. the tag push triggers .github/workflows/publish.yml

Options:
  -y, --yes          do not ask for confirmation
      --dry-run      print the plan and exit; change nothing
      --no-push      create the tag locally only
      --skip-checks  skip the production build before tagging
      --branch NAME  branch to publish from (default: main)
      --no-watch     push but do not wait for the Actions run
  -h, --help         show this help

Examples:
  scripts/auto_publish.sh --dry-run
  scripts/auto_publish.sh --no-watch
  scripts/auto_publish.sh --skip-checks

Requires git, node and pnpm. gh is optional; without it the script prints the
Actions URL instead of watching the run. The publish workflow runs the test suite.
EOF
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '\n→ %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
	case "$1" in
		-y | --yes) ASSUME_YES=1 ;;
		--dry-run) DRY_RUN=1 ;;
		--no-push) NO_PUSH=1 ;;
		--skip-checks) SKIP_CHECKS=1 ;;
		--no-watch) NO_WATCH=1 ;;
		--branch)
			[ $# -ge 2 ] || die "--branch needs a value"
			BRANCH="$2"
			shift
			;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			die "unexpected argument: $1 (prepare the version with scripts/bump-version.sh)"
			;;
	esac
	shift
done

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

VERSION="$(node -p "require('./packages/comonad/package.json').version")"
ROOT_VERSION="$(node -p "require('./package.json').version")"
PACK_VERSION="$(node -p "require('./packaging/comonad-extension-pack/package.json').version")"
LOCAL_VERSION="$(node -p "require('./packages/comonad-local/package.json').version")"

[ "$ROOT_VERSION" = "$VERSION" ] || \
	die "package.json is $ROOT_VERSION but packages/comonad/package.json is $VERSION; run scripts/bump-version.sh"
[ "$PACK_VERSION" = "$VERSION" ] || \
	die "packaging/comonad-extension-pack/package.json is $PACK_VERSION but packages/comonad/package.json is $VERSION; run scripts/bump-version.sh"
[ "$LOCAL_VERSION" = "$VERSION" ] || \
	die "packages/comonad-local/package.json is $LOCAL_VERSION but packages/comonad/package.json is $VERSION; run scripts/bump-version.sh"

node scripts/sync-vsix-version.mjs --check || \
	die "versioned install snippets are out of sync; run scripts/bump-version.sh"

if [ ! -f CHANGELOG.md ] || ! grep -Fq "## [$VERSION]" CHANGELOG.md; then
	warn "CHANGELOG.md has no ## [$VERSION] section; continuing"
fi

TAG="v$VERSION"
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
	die "tag $TAG already exists"
fi
REMOTE_TAG="$(git ls-remote --tags origin "refs/tags/$TAG")"
[ -z "$REMOTE_TAG" ] || die "tag $TAG already exists on origin"

PUBLISHER="$(node -p "require('./packages/comonad/package.json').publisher")"
EXTENSION="$(node -p "require('./packages/comonad/package.json').name")"
MARKETPLACE_LATEST=""

query_marketplace() {
	curl -fsS --max-time 15 -X POST 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery' \
		-H 'Accept: application/json;api-version=7.2-preview.1' \
		-H 'Content-Type: application/json' \
		--data "{\"filters\":[{\"criteria\":[{\"filterType\":7,\"value\":\"$PUBLISHER.$EXTENSION\"}]}],\"flags\":914}" |
		node -e '
			let input = "";
			process.stdin.on("data", chunk => input += chunk).on("end", () => {
				try {
					const version = JSON.parse(input).results?.[0]?.extensions?.[0]?.versions?.[0]?.version;
					if (version) process.stdout.write(version);
				} catch {}
			});
		'
}

version_gt() {
	node -e '
		const [a, b] = process.argv.slice(1).map(v => v.split(".").map(Number));
		const gt = a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
		process.exit(gt ? 0 : 1);
	' "$1" "$2"
}

if command -v curl >/dev/null 2>&1; then
	MARKETPLACE_LATEST="$(query_marketplace)" || MARKETPLACE_LATEST=""
	if [ -n "$MARKETPLACE_LATEST" ]; then
		version_gt "$VERSION" "$MARKETPLACE_LATEST" || \
			die "Marketplace already has $MARKETPLACE_LATEST; run scripts/bump-version.sh first"
	fi
else
	warn "curl not found; skipping the Marketplace version check"
fi

cat <<EOF

Publish plan
  branch:      $BRANCH
  version:     $VERSION
  local:       $LOCAL_VERSION
  tag:         $TAG
  marketplace: ${MARKETPLACE_LATEST:-unknown}
  build:       $([ "$SKIP_CHECKS" = 1 ] && echo "skipped" || echo "pnpm package")
  push:        $([ "$NO_PUSH" = 1 ] && echo "no" || echo "origin/$BRANCH + $TAG")

EOF

if [ "$DRY_RUN" = 1 ]; then
	info "Dry run: nothing changed, nothing tagged, nothing pushed"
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

if [ "$SKIP_CHECKS" != 1 ]; then
	[ -d node_modules ] || die "node_modules is missing; run pnpm install first"
	info "Running the production build"
	pnpm package
	if [ -n "$(git status --porcelain)" ]; then
		git status --short
		die "the build changed tracked files; commit them, then rerun"
	fi
fi

info "Creating tag $TAG"
git tag -a "$TAG" -m "$TAG" || die "git tag failed; inspect git status"

if [ "$NO_PUSH" = 1 ]; then
	info "Tagged locally (not pushed)"
	echo "  git push origin $BRANCH"
	echo "  git push origin $TAG"
	exit 0
fi

info "Pushing $BRANCH"
git push origin "$BRANCH"
info "Pushing $TAG (this triggers the publish workflow)"
if ! git push origin "$TAG"; then
	warn "the tag push failed; the release commit is already on origin"
	echo "Retry with: git push origin $TAG" >&2
	exit 1
fi

REPO_PATH="$(git remote get-url origin | sed -E 's#^git@github.com:##; s#^https://github.com/##; s#\.git$##')"
ACTIONS_URL="https://github.com/$REPO_PATH/actions/workflows/publish.yml"
MARKETPLACE_URL="https://marketplace.visualstudio.com/items?itemName=$PUBLISHER.$EXTENSION"

if [ "$NO_WATCH" = 1 ]; then
	info "Pushed; not waiting for the workflow"
	echo "  Actions:     $ACTIONS_URL"
	echo "  Marketplace: $MARKETPLACE_URL"
	exit 0
fi

if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
	info "Waiting for the publish workflow"
	RUN_ID=""
	for _ in 1 2 3 4 5; do
		RUN_ID="$(gh run list --workflow publish.yml --commit "$(git rev-parse HEAD)" --limit 1 --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null || true)"
		if [ -n "$RUN_ID" ]; then
			break
		fi
		sleep 3
	done
	if [ -z "$RUN_ID" ]; then
		warn "could not find the workflow run; open $ACTIONS_URL"
		exit 0
	fi
	if ! gh run watch "$RUN_ID" --exit-status; then
		warn "the publish workflow failed"
		echo "Inspect: gh run view $RUN_ID --log-failed" >&2
		echo "Retry after fixing: git tag -d $TAG && git push origin :refs/tags/$TAG" >&2
		exit 1
	fi

	info "Verifying the release"
	gh release view "$TAG" --json tagName,assets --jq '"release: \(.tagName) — " + ([.assets[].name] | join(", "))' || \
		warn "GitHub Release not visible yet"
else
	warn "gh is not authenticated; not watching the run"
	echo "  Actions:     $ACTIONS_URL"
	echo "  Marketplace: $MARKETPLACE_URL"
	exit 0
fi

info "Checking Marketplace for $VERSION"
LATEST=""
for _ in 1 2 3 4 5 6; do
	if command -v curl >/dev/null 2>&1; then
		LATEST="$(query_marketplace)" || LATEST=""
	fi
	if [ "$LATEST" = "$VERSION" ]; then
		break
	fi
	sleep 15
done

if [ "$LATEST" = "$VERSION" ]; then
	info "Marketplace: $VERSION"
else
	warn "Marketplace still reports ${LATEST:-unknown} (CDN cache); check $MARKETPLACE_URL"
fi

info "Release $TAG pushed"
