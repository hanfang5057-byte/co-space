#!/bin/sh
set -eu

NODE_VERSION=22.22.2
PACKAGE_NAME=agent-co-space
AGENT=
EXTENSION_ID=
UNINSTALL=false

while [ "$#" -gt 0 ]; do
  case "$1" in
    --agent)
      [ "$#" -ge 2 ] || { echo 'Missing value for --agent.' >&2; exit 2; }
      AGENT=$2
      shift 2
      ;;
    --extension-id)
      [ "$#" -ge 2 ] || { echo 'Missing value for --extension-id.' >&2; exit 2; }
      EXTENSION_ID=$2
      shift 2
      ;;
    --uninstall)
      UNINSTALL=true
      shift
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ "$UNINSTALL" = false ]; then
case "$AGENT" in
  workbuddy|claude-code|codex|cursor|gemini-cli|github-copilot|cline|windsurf|opencode) ;;
  *) echo 'Set --agent to a supported Agent name.' >&2; exit 2 ;;
esac
case "$EXTENSION_ID" in
  ''|*[!a-p]*) echo 'Set --extension-id to the 32-character Chrome extension ID.' >&2; exit 2 ;;
esac
[ "${#EXTENSION_ID}" -eq 32 ] || { echo 'Chrome extension ID must contain 32 characters.' >&2; exit 2; }
else
  [ -z "$AGENT" ] && [ -z "$EXTENSION_ID" ] || { echo 'Do not pass --agent or --extension-id with --uninstall.' >&2; exit 2; }
fi

OS=$(uname -s)
ARCH=$(uname -m)
case "$OS:$ARCH" in
  Darwin:x86_64) PLATFORM=darwin-x64; ARCHIVE=node-v${NODE_VERSION}-darwin-x64.tar.xz ;;
  Darwin:arm64|Darwin:aarch64) PLATFORM=darwin-arm64; ARCHIVE=node-v${NODE_VERSION}-darwin-arm64.tar.xz ;;
  Linux:x86_64) PLATFORM=linux-x64; ARCHIVE=node-v${NODE_VERSION}-linux-x64.tar.xz ;;
  Linux:aarch64|Linux:arm64) PLATFORM=linux-arm64; ARCHIVE=node-v${NODE_VERSION}-linux-arm64.tar.xz ;;
  *) echo "Unsupported platform: $OS $ARCH" >&2; exit 2 ;;
esac

BASE=${XDG_DATA_HOME:-"$HOME/.local/share"}/cospace
RUNTIME_DIR=$BASE/runtimes/node-v$NODE_VERSION-$PLATFORM
mkdir -p "$BASE/runtimes"
if [ "$UNINSTALL" = true ] && [ ! -x "$RUNTIME_DIR/bin/node" ]; then
  echo 'The CoSpace runtime is missing; there is no complete one-command installation to remove.' >&2
  exit 1
fi
if [ ! -x "$RUNTIME_DIR/bin/node" ] && [ -e "$RUNTIME_DIR" ]; then
  echo 'An incomplete Node.js runtime directory exists; remove it before retrying.' >&2
  exit 1
fi
if [ ! -x "$RUNTIME_DIR/bin/node" ]; then
  TMP=$(mktemp -d "$BASE/runtimes/.node-install.XXXXXX")
  trap 'rm -rf "$TMP"' EXIT HUP INT TERM
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${ARCHIVE}" -o "$TMP/$ARCHIVE"
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
  EXPECTED=$(awk -v file="$ARCHIVE" '$2 == file { print $1 }' "$TMP/SHASUMS256.txt")
  [ -n "$EXPECTED" ] || { echo 'Node.js checksum was not found.' >&2; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$TMP/$ARCHIVE" | awk '{ print $1 }')
  else
    ACTUAL=$(shasum -a 256 "$TMP/$ARCHIVE" | awk '{ print $1 }')
  fi
  [ "$EXPECTED" = "$ACTUAL" ] || { echo 'Node.js archive checksum verification failed.' >&2; exit 1; }
  mkdir "$TMP/runtime"
  tar -xJf "$TMP/$ARCHIVE" --strip-components=1 -C "$TMP/runtime"
  mv "$TMP/runtime" "$RUNTIME_DIR"
  rm -rf "$TMP"
  trap - EXIT HUP INT TERM
fi

NODE=$RUNTIME_DIR/bin/node
NPM_CLI=$RUNTIME_DIR/lib/node_modules/npm/bin/npm-cli.js
if [ "$UNINSTALL" = true ]; then
  [ -f "$BASE/current-version" ] || { echo 'No CoSpace one-command installation was found.' >&2; exit 1; }
  VERSION=$(cat "$BASE/current-version")
  PACKAGE_DIR=$BASE/versions/$VERSION/node_modules/$PACKAGE_NAME
  [ -f "$PACKAGE_DIR/package.json" ] || { echo 'The installed Companion package is missing.' >&2; exit 1; }
  "$NODE" "$PACKAGE_DIR/dist/cospace-agent-space.mjs" uninstall
  exit $?
fi
VERSION=$($NODE "$NPM_CLI" view "$PACKAGE_NAME@latest" version --json | tr -d '"\r\n ')
printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$' || {
  echo 'Could not resolve the latest Companion version from npm.' >&2
  exit 1
}
INSTALL_DIR=$BASE/versions/$VERSION
PACKAGE_DIR=$INSTALL_DIR/node_modules/$PACKAGE_NAME
if [ ! -f "$PACKAGE_DIR/package.json" ]; then
  [ ! -e "$INSTALL_DIR" ] || { echo 'An incomplete CoSpace installation exists for this version; remove it before retrying.' >&2; exit 1; }
  TMP=$(mktemp -d "$BASE/.cospace-install.XXXXXX")
  trap 'rm -rf "$TMP"' EXIT HUP INT TERM
  "$NODE" "$NPM_CLI" install --prefix "$TMP" --no-save --omit=dev --ignore-scripts --no-audit --no-fund "$PACKAGE_NAME@$VERSION"
  mkdir -p "$BASE/versions"
  mv "$TMP" "$INSTALL_DIR"
  trap - EXIT HUP INT TERM
fi

printf '%s\n' "$VERSION" > "$BASE/current-version.tmp"
mv "$BASE/current-version.tmp" "$BASE/current-version"
"$NODE" "$PACKAGE_DIR/dist/cospace-agent-space.mjs" setup --agent "$AGENT" --extension-id "$EXTENSION_ID"
echo "CoSpace Companion $VERSION is ready. Restart $AGENT to connect it."
