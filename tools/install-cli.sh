#!/bin/sh
# Installs the Celorga CLI from a git ref, or updates an earlier install.
#
#   sh tools/install-cli.sh [--ref REF] [--repo URL] [--skip-build]
#   curl -fsSL https://raw.githubusercontent.com/aviaviavi/celorga/main/tools/install-cli.sh | sh
#
# Each commit is built once into $CELORGA_CLI_BUILDS/<commit> (default
# ~/.local/share/celorga-cli-builds). The "current" link there selects the
# build, and small shims in $CELORGA_BIN_DIR (default ~/.local/bin) run it
# with whatever node is on PATH, so switching Node versions (for example
# with nvm) keeps the commands working. Earlier builds are kept; the script
# prints the command that switches back.
set -eu

repo="${CELORGA_REPO:-https://github.com/aviaviavi/celorga.git}"
ref="main"
skip_build=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) ref="$2"; shift 2 ;;
    --repo) repo="$2"; shift 2 ;;
    --skip-build) skip_build=1; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "install-cli: unknown argument: $1" >&2; exit 2 ;;
  esac
done

builds="${CELORGA_CLI_BUILDS:-$HOME/.local/share/celorga-cli-builds}"
bin_dir="${CELORGA_BIN_DIR:-$HOME/.local/bin}"
command -v git >/dev/null || { echo "install-cli: git is required" >&2; exit 1; }
if [ "$skip_build" = 0 ]; then
  command -v node >/dev/null || { echo "install-cli: node is required" >&2; exit 1; }
  command -v npm >/dev/null || { echo "install-cli: npm is required" >&2; exit 1; }
fi
mkdir -p "$builds" "$bin_dir"

incoming="$(mktemp -d "$builds/.incoming.XXXXXX")"
trap 'rm -rf "$incoming"' EXIT
git clone --quiet "$repo" "$incoming/src"
git -C "$incoming/src" -c advice.detachedHead=false checkout --quiet --detach "$ref" 2>/dev/null \
  || git -C "$incoming/src" -c advice.detachedHead=false checkout --quiet --detach "origin/$ref"
commit="$(git -C "$incoming/src" rev-parse --short=8 HEAD)"
dest="$builds/$commit"

if [ -f "$dest/dist/cli.js" ]; then
  echo "install-cli: $commit is already built in $dest"
else
  rm -rf "$dest"
  mv "$incoming/src" "$dest"
  if [ "$skip_build" = 0 ]; then
    echo "install-cli: building $commit in $dest"
    (cd "$dest" && npm ci --no-audit --no-fund && npm run build)
  fi
  [ -f "$dest/dist/cli.js" ] || { echo "install-cli: $dest has no dist/cli.js; the build failed" >&2; rm -rf "$dest"; exit 1; }
fi
chmod +x "$dest/dist/cli.js" "$dest/dist/lsp.js" 2>/dev/null || true

previous=""
[ -L "$builds/current" ] && previous="$(readlink "$builds/current")"
# -n replaces the link itself instead of following it into the old build.
ln -sfn "$dest" "$builds/current"

for name in celorga org2 celorga-lsp org2-lsp; do
  case "$name" in *-lsp) entry=lsp.js ;; *) entry=cli.js ;; esac
  shim="$bin_dir/$name"
  if [ -e "$shim" ] && ! grep -q "celorga-cli-builds\|CELORGA_CLI_BUILDS\|install-cli.sh" "$shim" 2>/dev/null; then
    echo "install-cli: leaving $shim alone; it was not installed by this script" >&2
    continue
  fi
  printf '#!/bin/sh\n# Installed by celorga tools/install-cli.sh\nexec node "%s/current/dist/%s" "$@"\n' "$builds" "$entry" > "$shim.tmp"
  chmod +x "$shim.tmp"
  mv -f "$shim.tmp" "$shim"
done

echo "install-cli: celorga now runs $commit ($dest)"
if [ -n "$previous" ] && [ "$previous" != "$dest" ]; then
  echo "install-cli: to switch back: ln -sfn \"$previous\" \"$builds/current\""
fi
found="$(command -v celorga 2>/dev/null || true)"
if [ "$found" != "$bin_dir/celorga" ]; then
  echo "install-cli: note: celorga on PATH is ${found:-missing}; put $bin_dir first in PATH (or remove the other install) to use this build" >&2
fi
