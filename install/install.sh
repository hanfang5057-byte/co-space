#!/bin/sh
# CoSpace Companion installer for macOS and Linux.
#
# Installs the Rust Companion binary and the CoSpace review skill, then registers
# the browser Native Messaging Host for every Chromium-based browser that is
# installed. It needs only curl and tar: no Node.js, no npm, no compiler.
#
# Usage:
#   curl -fsSL <site>/install/install.sh | sh -s -- --extension-id <id>
#   sh install.sh --extension-id <id> [--browser chrome,edge] [--version <ver>]
#   sh install.sh --uninstall
#
# Use the rendered installer matching the release. The site build authenticates
# the manifest and pins archive and skill digests independently of sidecars.
set -eu

SITE_BASE="${COSPACE_SITE_BASE:-__COSPACE_SITE_BASE__}"
if [ "$SITE_BASE" = "__COSPACE_SITE_BASE__" ]; then
  SITE_BASE="https://cospace.hakov.cn"
fi
SITE_BASE=${SITE_BASE%/}
DOWNLOAD_BASE="$SITE_BASE/downloads/browser-companion"

EXTENSION_IDS=""
AGENT_LABEL=
BROWSERS=""
VERSION=""
UNINSTALL=false

usage() {
  cat <<'TEXT'
Install the CoSpace Companion for an AI assistant.

Options:
  --extension-id <id>   Allow one browser extension id (32 letters a-p).
                        Repeat for more than one extension.
  --agent <id>          Label this assistant in the popup (for example claude-code).
                        Only a display name; it grants nothing.
  --browser <list>      chrome,edge,brave,chromium or all (default: detected).
  --version <version>   Require the version pinned by this installer.
  --uninstall           Remove the Companion and its browser registration.
  -h, --help            Show this help.

Environment:
  COSPACE_SITE_BASE     Override the download site (mirror or enterprise host).
TEXT
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --extension-id)
      if [ "$#" -lt 2 ]; then
        echo 'Missing value for --extension-id.' >&2
        exit 2
      fi
      case "$2" in
        ''|*[!a-p]*) echo 'A Chrome extension id contains 32 letters a-p.' >&2; exit 2 ;;
      esac
      if [ "${#2}" -ne 32 ]; then
        echo 'A Chrome extension id contains 32 letters a-p.' >&2
        exit 2
      fi
      EXTENSION_IDS="$EXTENSION_IDS $2"
      shift 2
      ;;
    --browser)
      if [ "$#" -lt 2 ]; then
        echo 'Missing value for --browser.' >&2
        exit 2
      fi
      BROWSERS=$2
      shift 2
      ;;
    --agent)
      if [ "$#" -lt 2 ]; then
        echo 'Missing value for --agent.' >&2
        exit 2
      fi
      AGENT_LABEL=$2
      shift 2
      ;;
    --version)
      if [ "$#" -lt 2 ]; then
        echo 'Missing value for --version.' >&2
        exit 2
      fi
      VERSION=$2
      shift 2
      ;;
    --uninstall)
      UNINSTALL=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

fail() {
  echo "CoSpace install failed: $1" >&2
  echo 'Companion binary and browser registration were not completed; Skill not run.' >&2
  echo 'Fix the cause and rerun this installer.' >&2
  exit 1
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    SHA256_LINE=$(sha256sum "$1") || return 1
  elif command -v shasum >/dev/null 2>&1; then
    SHA256_LINE=$(shasum -a 256 "$1") || return 1
  else
    return 1
  fi
  SHA256_VALUE=$(printf '%s\n' "$SHA256_LINE" | awk 'NR == 1 { print tolower($1) }')
  [ -n "$SHA256_VALUE" ] || return 1
  printf '%s\n' "$SHA256_VALUE"
}

try_fetch() {
  # $1 URL, $2 destination. Bounded connect/total time with two retries.
  curl -fsSL --connect-timeout 8 --max-time 180 --retry 2 --retry-delay 1 \
    -o "$2" "$1" 2>/dev/null
}

fetch() {
  try_fetch "$1" "$2" || fail "could not download $1"
}

# Print a stable identity for a path without following a symbolic link.
path_identity() {
  if command -v stat >/dev/null 2>&1; then
    if PATH_ID=$(stat -c '%d:%i' "$1" 2>/dev/null); then
      printf '%s\n' "$PATH_ID"
      return 0
    fi
    if PATH_ID=$(stat -f '%d:%i' "$1" 2>/dev/null); then
      printf '%s\n' "$PATH_ID"
      return 0
    fi
  fi
  if command -v ls >/dev/null 2>&1; then
    PATH_ID=$(LC_ALL=C ls -di "$1" 2>/dev/null | awk 'NR == 1 { print $1 }')
    if [ -n "$PATH_ID" ]; then
      printf 'inode:%s\n' "$PATH_ID"
      return 0
    fi
  fi
  return 1
}

release_install_lock() {
  if [ "${LOCK_HELD:-no}" = yes ]; then
    LOCK_HELD=no
    if [ -d "$LOCK_DIR" ] && [ ! -L "$LOCK_DIR" ]; then
      rm -f "$LOCK_DIR/$LOCK_ENTRY" 2>/dev/null || true
      rmdir "$LOCK_DIR" 2>/dev/null || true
    fi
  fi
}

# Serialize installers on one installation root. The lock is a directory whose
# owner file name carries the owning pid. Stale cleanup removes only that exact
# owner file and then rmdirs an empty directory, so a concurrent reclaimer can
# never move or delete a valid lock that replaced the stale one.
acquire_install_lock() {
  LOCK_DIR="$INSTALL_ROOT/.install.lock"
  LOCK_NONCE_FILE=$(mktemp "${TMPDIR:-/tmp}/cospace-lock.XXXXXX") ||
    fail 'could not create an installation lock token'
  LOCK_NONCE=${LOCK_NONCE_FILE##*.}
  rm -f "$LOCK_NONCE_FILE"
  LOCK_ENTRY="owner.$$.$LOCK_NONCE"
  LOCK_HELD=no
  LOCK_ATTEMPT=0
  while [ "$LOCK_ATTEMPT" -lt 8 ]; do
    LOCK_ATTEMPT=$((LOCK_ATTEMPT + 1))
    if [ -L "$LOCK_DIR" ] || { [ -e "$LOCK_DIR" ] && [ ! -d "$LOCK_DIR" ]; }; then
      fail "unsafe installation lock at $LOCK_DIR; inspect and remove it before retrying"
    fi
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      LOCK_CREATED_ID=$(path_identity "$LOCK_DIR") || {
        fail "installation lock changed while acquiring it; rerun this installer"
      }
      if (umask 077; printf '%s\n' "$LOCK_ENTRY" > "$LOCK_DIR/$LOCK_ENTRY") 2>/dev/null; then
        LOCK_CURRENT_ID=$(path_identity "$LOCK_DIR" || true)
        LOCK_CURRENT_ENTRY=$(ls -A "$LOCK_DIR" 2>/dev/null || true)
        if [ "$LOCK_CURRENT_ID" = "$LOCK_CREATED_ID" ] && [ "$LOCK_CURRENT_ENTRY" = "$LOCK_ENTRY" ]; then
          LOCK_HELD=yes
          return 0
        fi
      fi
      rm -f "$LOCK_DIR/$LOCK_ENTRY" 2>/dev/null || true
      rmdir "$LOCK_DIR" 2>/dev/null || true
      fail "installation lock changed while acquiring it; rerun this installer"
    fi
    if [ ! -d "$LOCK_DIR" ] || [ -L "$LOCK_DIR" ]; then
      continue
    fi
    LOCK_ENTRIES=$(ls -A "$LOCK_DIR" 2>/dev/null) || continue
    if [ -z "$LOCK_ENTRIES" ]; then
      # An interrupted mkdir leaves an empty directory; give a live owner a
      # moment to record its entry before removing it atomically.
      sleep 1
      rmdir "$LOCK_DIR" 2>/dev/null || true
      continue
    fi
    LOCK_LIVE=no
    LOCK_STALE_ENTRIES=
    LOCK_UNSAFE=no
    for LOCK_NAME in $LOCK_ENTRIES; do
      case "$LOCK_NAME" in
        owner.*.*) ;;
        *) LOCK_UNSAFE=yes; break ;;
      esac
      LOCK_REST=${LOCK_NAME#owner.}
      LOCK_PID=${LOCK_REST%%.*}
      LOCK_NONCE=${LOCK_REST#*.}
      case "$LOCK_PID" in
        ''|*[!0-9]*) LOCK_UNSAFE=yes; break ;;
      esac
      case "$LOCK_NONCE" in
        ''|*[!0-9A-Za-z]*) LOCK_UNSAFE=yes; break ;;
      esac
      if kill -0 "$LOCK_PID" 2>/dev/null; then
        LOCK_LIVE=yes
      else
        LOCK_STALE_ENTRIES="$LOCK_STALE_ENTRIES $LOCK_NAME"
      fi
    done
    if [ "$LOCK_UNSAFE" = yes ]; then
      fail "unsafe installation lock at $LOCK_DIR; inspect and remove it before retrying"
    fi
    if [ "$LOCK_LIVE" = yes ]; then
      fail "another CoSpace installation is already running; wait for it to finish and rerun this installer"
    fi
    for LOCK_NAME in $LOCK_STALE_ENTRIES; do
      rm -f "$LOCK_DIR/$LOCK_NAME" 2>/dev/null || true
    done
    rmdir "$LOCK_DIR" 2>/dev/null || true
  done
  fail "could not acquire the installation lock at $LOCK_DIR; remove it if no other installer is running and rerun"
}

if [ "$(uname -s)" = "Darwin" ]; then
  INSTALL_ROOT="$HOME/.cospace-companion"
else
  INSTALL_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/cospace-companion"
fi
BIN_LINK="$INSTALL_ROOT/bin/cospace-companion"

if [ "$UNINSTALL" = true ]; then
  if [ ! -d "$INSTALL_ROOT" ]; then
    echo 'No CoSpace Companion installation was found; nothing to remove.'
    exit 0
  fi
  UNINSTALL_BIN=
  if [ -x "$BIN_LINK" ]; then
    UNINSTALL_BIN="$BIN_LINK"
  else
    for candidate in "$INSTALL_ROOT"/versions/*/cospace-companion; do
      if [ -x "$candidate" ]; then
        UNINSTALL_BIN="$candidate"
      fi
    done
  fi
  if [ -z "$UNINSTALL_BIN" ]; then
    echo 'CoSpace Companion files remain, but the executable entry is missing; browser registrations were not changed.' >&2
    echo "Inspect and restore $INSTALL_ROOT, or remove the browser registrations manually, then retry uninstall." >&2
    exit 1
  fi
  if [ -n "$BROWSERS" ]; then
    if "$UNINSTALL_BIN" uninstall-host --browser "$BROWSERS"; then UNINSTALL_STATUS=0; else UNINSTALL_STATUS=$?; fi
  else
    if "$UNINSTALL_BIN" uninstall-host; then UNINSTALL_STATUS=0; else UNINSTALL_STATUS=$?; fi
  fi
  if [ "$UNINSTALL_STATUS" -ne 0 ]; then
    echo "CoSpace Companion was not fully removed; $INSTALL_ROOT was kept for retry." >&2
    exit "$UNINSTALL_STATUS"
  fi
  case "$BROWSERS" in
    ''|all) ;;
    *)
      echo "CoSpace Companion is kept at $INSTALL_ROOT because other browser registrations may still use it. Run this command without --browser to remove it completely."
      exit 0
      ;;
  esac
  rm -rf "$INSTALL_ROOT"
  echo 'CoSpace Companion removed. Your documents stay in the browser extension.'
  exit 0
fi

case "$(uname -s):$(uname -m)" in
  Darwin:x86_64) PLATFORM=darwin-x64 ;;
  Darwin:arm64|Darwin:aarch64) PLATFORM=darwin-arm64 ;;
  Linux:x86_64) PLATFORM=linux-x64 ;;
  Linux:aarch64|Linux:arm64) PLATFORM=linux-arm64 ;;
  *)
    fail "this computer ($(uname -s) $(uname -m)) is not a supported platform yet"
    ;;
esac

if [ -z "$VERSION" ]; then
  LATEST_FILE=$(mktemp "${TMPDIR:-/tmp}/cospace-latest.XXXXXX")
  fetch "$DOWNLOAD_BASE/latest.txt" "$LATEST_FILE"
  VERSION=$(tr -d ' \t\r\n' < "$LATEST_FILE")
  rm -f "$LATEST_FILE"
fi
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' ||
  fail "the published version '$VERSION' is not a stable release"

ARCHIVE="cospace-companion-$PLATFORM.tar.gz"
VERSION_ROOT="$INSTALL_ROOT/versions/$VERSION"
TARGET_BIN="$VERSION_ROOT/cospace-companion"
TEMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/cospace-install.XXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT
trap 'exit 1' HUP INT TERM

fetch "$DOWNLOAD_BASE/$VERSION/$ARCHIVE" "$TEMP_DIR/$ARCHIVE"
fetch "$DOWNLOAD_BASE/$VERSION/$ARCHIVE.sha256" "$TEMP_DIR/$ARCHIVE.sha256"
EXPECTED=$(awk 'NR == 1 { print tolower($1) }' "$TEMP_DIR/$ARCHIVE.sha256")
ACTUAL=$(sha256_of "$TEMP_DIR/$ARCHIVE") || fail 'could not calculate the SHA-256 checksum'
if [ -z "$EXPECTED" ]; then
  fail "the checksum file for $ARCHIVE is empty"
fi
if [ "$EXPECTED" != "$ACTUAL" ]; then
  fail "checksum mismatch for $ARCHIVE; the download was rejected"
fi

# The trusted site build authenticates the manifest before embedding these pins.
PINNED_SKILL=$(printf '%s\n' '__COSPACE_INSTALL_PINS__' |
  awk -F '[|]' -v v="$VERSION" -v f="$ARCHIVE" -v d="$ACTUAL" '$1 == v && $2 == f && ("x" $3) == ("x" d) { print $4 }')
[ -n "$PINNED_SKILL" ] || fail 'archive does not match the trusted installer manifest'

ARCHIVE_ENTRIES=$(LC_ALL=C tar -tzf "$TEMP_DIR/$ARCHIVE" 2>/dev/null) ||
  fail "could not inspect $ARCHIVE"
[ "$ARCHIVE_ENTRIES" = 'cospace-companion' ] ||
  fail 'the archive must contain only cospace-companion at its root'
ARCHIVE_DETAIL=$(LC_ALL=C tar -tvzf "$TEMP_DIR/$ARCHIVE" 2>/dev/null) ||
  fail "could not inspect $ARCHIVE"
case "$ARCHIVE_DETAIL" in
  -*) ;;
  *) fail 'the archive entry cospace-companion must be a regular file' ;;
esac
mkdir "$TEMP_DIR/stage"
tar -xzf "$TEMP_DIR/$ARCHIVE" -C "$TEMP_DIR/stage" ||
  fail 'could not extract the Companion archive'
STAGE_ENTRIES=$(ls -A "$TEMP_DIR/stage" 2>/dev/null) || fail 'could not inspect the staged archive'
[ "$STAGE_ENTRIES" = 'cospace-companion' ] ||
  fail 'the archive must contain only cospace-companion at its root'
STAGED="$TEMP_DIR/stage/cospace-companion"
[ -f "$STAGED" ] && [ ! -L "$STAGED" ] || fail 'the archive did not contain a regular cospace-companion file'
[ -s "$STAGED" ] || fail 'the staged Companion is empty'
chmod 755 "$STAGED" || fail 'could not make the staged Companion executable'
[ -x "$STAGED" ] || fail 'the staged Companion is not executable'
mkdir -p "$INSTALL_ROOT" || fail "could not create $INSTALL_ROOT"
acquire_install_lock
trap 'rm -rf "$TEMP_DIR"; release_install_lock' EXIT
mkdir -p "$VERSION_ROOT" "$INSTALL_ROOT/bin"
[ ! -L "$TARGET_BIN" ] && [ ! -d "$TARGET_BIN" ] && [ ! -d "$BIN_LINK" ] ||
  fail 'unsafe installation destination; Skill not run'
# Keep the journal on the destination volume, including on failed recovery.
JOURNAL=$(mktemp -d "$INSTALL_ROOT/.install.XXXXXX")
restore_entry() {
  if [ -e "$JOURNAL/$1" ] || [ -L "$JOURNAL/$1" ]; then
    mv -f "$JOURNAL/$1" "$2"
  else
    rm -f "$2"
  fi
}
target_still_owned() {
  [ -f "$TARGET_BIN" ] && [ ! -L "$TARGET_BIN" ] || return 1
  [ -n "$TARGET_ID" ] || return 1
  CURRENT_TARGET_ID=$(path_identity "$TARGET_BIN") || return 1
  [ "$CURRENT_TARGET_ID" = "$TARGET_ID" ] || return 1
  CURRENT_TARGET_SHA=$(sha256_of "$TARGET_BIN") || return 1
  [ "$CURRENT_TARGET_SHA" = "$TARGET_SHA" ]
}
entry_still_owned() {
  [ -L "$BIN_LINK" ] || return 1
  [ -n "$ENTRY_ID" ] || return 1
  CURRENT_ENTRY_ID=$(path_identity "$BIN_LINK") || return 1
  [ "$CURRENT_ENTRY_ID" = "$ENTRY_ID" ] || return 1
  [ "$(readlink "$BIN_LINK")" = "$ENTRY_TARGET" ]
}
rollback_install() {
  status=$?
  trap - EXIT HUP INT TERM
  set +e
  residual=
  conflict=no
  if [ "$changed_target" = yes ]; then
    if target_still_owned; then
      restore_entry target "$TARGET_BIN" || residual="$TARGET_BIN"
    else
      conflict=yes
      echo "CoSpace install conflict: $TARGET_BIN was changed outside this installation; it was left unchanged." >&2
    fi
  fi
  if [ "$changed_entry" = yes ]; then
    if entry_still_owned; then
      restore_entry entry "$BIN_LINK" || residual="$residual $BIN_LINK"
    else
      conflict=yes
      echo "CoSpace install conflict: $BIN_LINK was changed outside this installation; it was left unchanged." >&2
    fi
  fi
  if [ -n "$residual" ]; then
    echo "Rollback incomplete: $residual; backups: $JOURNAL; browser registration was not completed; Skill not run" >&2
  elif [ "$conflict" = yes ]; then
    echo "Rollback kept external changes; recovery backups: $JOURNAL; browser registration was not completed; Skill not run" >&2
  else
    echo "Binary and entry rolled back; browser registration was not completed; Skill not run" >&2
    rm -rf "$JOURNAL"
  fi
  rm -rf "$TEMP_DIR"
  release_install_lock
  exit "$status"
}
changed_target=no
changed_entry=no
TARGET_ID=
TARGET_SHA=
ENTRY_ID=
ENTRY_TARGET=
trap rollback_install EXIT
trap 'exit 1' HUP INT TERM
if [ -L "$BIN_LINK" ]; then
  previous=$(readlink "$BIN_LINK")
  ln -s "$previous" "$JOURNAL/entry"
elif [ -e "$BIN_LINK" ]; then
  fail 'refusing to replace an unmanaged entry'
fi
if [ -e "$TARGET_BIN" ]; then
  [ -f "$TARGET_BIN" ] || fail 'invalid version entry'
  cp -p "$TARGET_BIN" "$JOURNAL/target"
fi
TARGET_SHA=$(sha256_of "$STAGED") || fail 'could not calculate the staged binary checksum'
cp -p "$STAGED" "$JOURNAL/new"
TARGET_ID=$(path_identity "$JOURNAL/new") || fail 'could not record the staged binary identity'
ln -s "$TARGET_BIN" "$JOURNAL/link"
ENTRY_TARGET="$TARGET_BIN"
ENTRY_ID=$(path_identity "$JOURNAL/link") || fail 'could not record the staged entry identity'
mv -f "$JOURNAL/new" "$TARGET_BIN"
changed_target=yes
mv -f "$JOURNAL/link" "$BIN_LINK"
changed_entry=yes

set -- install-host
if [ -n "$BROWSERS" ]; then
  set -- "$@" --browser "$BROWSERS"
fi
if [ -n "$AGENT_LABEL" ]; then
  set -- "$@" --agent "$AGENT_LABEL"
fi
for EXTENSION_ID in $EXTENSION_IDS; do
  set -- "$@" --extension-id "$EXTENSION_ID"
done
echo
"$BIN_LINK" "$@" || fail 'browser registration failed'
cleanup_after_install() {
  status=$?
  trap - EXIT HUP INT TERM
  rm -rf "$TEMP_DIR"
  release_install_lock
  exit "$status"
}
trap cleanup_after_install EXIT
trap 'exit 1' HUP INT TERM
rm -rf "$JOURNAL"

# Return success when a path under $HOME contains a symbolic link or the wrong type.
# $1 is the absolute path, $2 is `dir` or `file`.
skill_path_unsafe() {
  SKILL_PATH=$1
  SKILL_KIND=$2
  case "$SKILL_PATH" in
    "$HOME"/*) ;;
    *) return 0 ;;
  esac
  SKILL_REL=${SKILL_PATH#"$HOME"/}
  SKILL_CURRENT=$HOME
  while :; do
    case "$SKILL_REL" in
      */*) SKILL_PART=${SKILL_REL%%/*}; SKILL_REL=${SKILL_REL#*/}; SKILL_FINAL=0 ;;
      *) SKILL_PART=$SKILL_REL; SKILL_REL=; SKILL_FINAL=1 ;;
    esac
    SKILL_CURRENT="$SKILL_CURRENT/$SKILL_PART"
    if [ -L "$SKILL_CURRENT" ]; then
      return 0
    fi
    if [ "$SKILL_FINAL" -eq 0 ]; then
      if [ -e "$SKILL_CURRENT" ] && [ ! -d "$SKILL_CURRENT" ]; then
        return 0
      fi
      continue
    fi
    if [ "$SKILL_KIND" = 'dir' ]; then
      if [ -e "$SKILL_CURRENT" ] && [ ! -d "$SKILL_CURRENT" ]; then
        return 0
      fi
    elif [ -e "$SKILL_CURRENT" ] && [ ! -f "$SKILL_CURRENT" ]; then
      return 0
    fi
    return 1
  done
}

# Print the recorded digest when the marker is valid. Return 1 when it is absent
# or malformed, and 2 when an existing marker could not be read.
read_skill_marker() {
  if [ ! -e "$1" ]; then
    return 1
  fi
  if [ ! -f "$1" ] || [ -L "$1" ]; then
    return 1
  fi
  if ! SKILL_MARKER_JSON=$(tr -d '[:space:]' < "$1" 2>/dev/null); then
    return 2
  fi
  SKILL_MARKER_SHA=$(printf '%s\n' "$SKILL_MARKER_JSON" |
    sed -n 's/^{"schema":1,"sha256":"\([0-9a-f]\{64\}\)"}$/\1/p')
  [ -n "$SKILL_MARKER_SHA" ] || return 1
  printf '%s\n' "$SKILL_MARKER_SHA"
}

# Record which bytes CoSpace installed, in the same marker format the Companion writes.
write_skill_marker() {
  # $1 destination directory, $2 lowercase SHA-256 of the installed SKILL.md.
  SKILL_MARKER_PATH="$1/.cospace-install.json"
  SKILL_MARKER_TEMP=$(mktemp "$1/.cospace-install.json.XXXXXX") || return 1
  if ! printf '{\n  "schema": 1,\n  "sha256": "%s"\n}\n' "$2" > "$SKILL_MARKER_TEMP"; then
    rm -f "$SKILL_MARKER_TEMP"
    return 1
  fi
  if ! chmod 600 "$SKILL_MARKER_TEMP"; then
    rm -f "$SKILL_MARKER_TEMP"
    return 1
  fi
  if ! mv "$SKILL_MARKER_TEMP" "$SKILL_MARKER_PATH"; then
    rm -f "$SKILL_MARKER_TEMP"
    return 1
  fi
  if [ "$(read_skill_marker "$SKILL_MARKER_PATH" || true)" != "$2" ]; then
    return 1
  fi
}

# Keep a byte-identical copy of the skill before it is replaced. Prints its path.
backup_skill_file() {
  SKILL_BACKUP_PATH="$1/.SKILL.md.cospace-bak.$(date +%Y%m%dT%H%M%S).$$"
  if [ -e "$SKILL_BACKUP_PATH" ] || [ -L "$SKILL_BACKUP_PATH" ]; then
    return 1
  fi
  if ! cp "$2" "$SKILL_BACKUP_PATH"; then
    rm -f "$SKILL_BACKUP_PATH"
    return 1
  fi
  if ! cmp -s "$2" "$SKILL_BACKUP_PATH"; then
    rm -f "$SKILL_BACKUP_PATH"
    return 1
  fi
  if ! chmod 600 "$SKILL_BACKUP_PATH"; then
    rm -f "$SKILL_BACKUP_PATH"
    return 1
  fi
  printf '%s\n' "$SKILL_BACKUP_PATH"
}

# Write a skill through a temporary file beside it, then rename it into place.
write_skill_file() {
  # $1 source file, $2 destination, $3 expected lowercase SHA-256.
  SKILL_WRITE_TEMP=$(mktemp "$(dirname "$2")/.SKILL.md.XXXXXX") || return 1
  if ! cp "$1" "$SKILL_WRITE_TEMP"; then
    rm -f "$SKILL_WRITE_TEMP"
    return 1
  fi
  if [ "$(sha256_of "$SKILL_WRITE_TEMP")" != "$3" ]; then
    rm -f "$SKILL_WRITE_TEMP"
    return 1
  fi
  if ! chmod 600 "$SKILL_WRITE_TEMP"; then
    rm -f "$SKILL_WRITE_TEMP"
    return 1
  fi
  if ! mv "$SKILL_WRITE_TEMP" "$2"; then
    rm -f "$SKILL_WRITE_TEMP"
    return 1
  fi
}

SKILL_INSTALLED=0
SKILL_CURRENT_COUNT=0
SKILL_SKIPPED=0
SKILL_FAILED=0
SKILL_AGENTS_FOUND=0
SKILL_SOURCE_FAILED=0

print_skill_summary() {
  echo "CoSpace skill summary: installed=$SKILL_INSTALLED, current=$SKILL_CURRENT_COUNT, skipped=$SKILL_SKIPPED, failed=$SKILL_FAILED"
  if [ "$SKILL_SOURCE_FAILED" -eq 0 ] && [ "$SKILL_AGENTS_FOUND" -eq 0 ]; then
    echo '  No supported assistant directory was found; the CoSpace skill was not installed.' >&2
  fi
}

install_skill() {
  SKILL_URL="$DOWNLOAD_BASE/$VERSION/skills/cospace-review/SKILL.md"
  SKILL_TEMP="$TEMP_DIR/SKILL.md"
  if ! try_fetch "$SKILL_URL" "$SKILL_TEMP"; then
    echo '  Could not download the CoSpace skill; the skill was not installed.' >&2
    SKILL_SOURCE_FAILED=1
    SKILL_FAILED=$((SKILL_FAILED + 1))
    print_skill_summary
    return 1
  fi
  if ! try_fetch "$SKILL_URL.sha256" "$TEMP_DIR/SKILL.sha256"; then
    echo '  Could not download the CoSpace skill checksum file; the skill was not installed.' >&2
    SKILL_SOURCE_FAILED=1
    SKILL_FAILED=$((SKILL_FAILED + 1))
    print_skill_summary
    return 1
  fi
  EXPECTED_SKILL=$(awk 'NR == 1 { print tolower($1) }' "$TEMP_DIR/SKILL.sha256")
  if ! printf '%s' "$EXPECTED_SKILL" | grep -Eq '^[0-9a-f]{64}$'; then
    echo '  The CoSpace skill checksum file is empty or invalid; the skill was not installed.' >&2
    SKILL_SOURCE_FAILED=1
    SKILL_FAILED=$((SKILL_FAILED + 1))
    print_skill_summary
    return 1
  fi
  if ! ACTUAL_SKILL=$(sha256_of "$SKILL_TEMP"); then
    echo '  Could not calculate the CoSpace skill checksum; the skill was not installed.' >&2
    SKILL_SOURCE_FAILED=1
    SKILL_FAILED=$((SKILL_FAILED + 1))
    print_skill_summary
    return 1
  fi
  if [ "$EXPECTED_SKILL" != "$ACTUAL_SKILL" ] || [ "$PINNED_SKILL" != "$ACTUAL_SKILL" ]; then
    echo '  The CoSpace skill checksum does not match the downloaded file; the skill was not installed.' >&2
    SKILL_SOURCE_FAILED=1
    SKILL_FAILED=$((SKILL_FAILED + 1))
    print_skill_summary
    return 1
  fi
  # Only touch assistants that are already on this computer.
  for AGENT_DIR in .claude .cursor .agents .workbuddy .gemini .copilot .codeium .config/opencode; do
    BASE="$HOME/$AGENT_DIR"
    if [ ! -d "$BASE" ]; then
      continue
    fi
    SKILL_AGENTS_FOUND=$((SKILL_AGENTS_FOUND + 1))
    DESTINATION="$BASE/skills/cospace-review"
    INSTALLED="$DESTINATION/SKILL.md"
    SKILL_MARKER="$DESTINATION/.cospace-install.json"
    if skill_path_unsafe "$DESTINATION" dir; then
      echo "  Skipped the CoSpace skill for $AGENT_DIR: the path contains a symbolic link or is not a directory." >&2
      SKILL_SKIPPED=$((SKILL_SKIPPED + 1))
      continue
    fi
    if skill_path_unsafe "$INSTALLED" file; then
      echo "  Skipped the CoSpace skill for $AGENT_DIR: the skill file is a symbolic link or not a regular file." >&2
      SKILL_SKIPPED=$((SKILL_SKIPPED + 1))
      continue
    fi
    if skill_path_unsafe "$SKILL_MARKER" file; then
      echo "  Skipped the CoSpace skill for $AGENT_DIR: the install marker is a symbolic link or not a regular file." >&2
      SKILL_SKIPPED=$((SKILL_SKIPPED + 1))
      continue
    fi
    if ! mkdir -p "$DESTINATION"; then
      echo "  Could not create $DESTINATION for the CoSpace skill." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    fi
    if [ ! -f "$INSTALLED" ]; then
      if [ -e "$SKILL_MARKER" ]; then
        echo "  Kept the existing CoSpace skill for $AGENT_DIR: its install marker is present but SKILL.md is missing; the existing skill was left unchanged." >&2
        SKILL_SKIPPED=$((SKILL_SKIPPED + 1))
        continue
      fi
      if ! write_skill_file "$SKILL_TEMP" "$INSTALLED" "$ACTUAL_SKILL"; then
        echo "  Could not install the CoSpace skill for $AGENT_DIR: the file could not be written." >&2
        SKILL_FAILED=$((SKILL_FAILED + 1))
        continue
      fi
      if write_skill_marker "$DESTINATION" "$ACTUAL_SKILL"; then
        echo "  Installed the CoSpace skill for $AGENT_DIR"
        SKILL_INSTALLED=$((SKILL_INSTALLED + 1))
      else
        echo "  Could not record the CoSpace skill install marker in $DESTINATION; removed the unowned copy for retry." >&2
        if ! rm -f "$INSTALLED"; then
          echo "  Could not remove the unowned skill file $INSTALLED; fix permissions and rerun." >&2
        fi
        if [ -e "$SKILL_MARKER" ] || [ -L "$SKILL_MARKER" ]; then
          if ! rm -f "$SKILL_MARKER"; then
            echo "  Could not remove the incomplete install marker $SKILL_MARKER." >&2
          fi
        fi
        SKILL_FAILED=$((SKILL_FAILED + 1))
      fi
      continue
    fi
    EXISTING_SKILL=$(sha256_of "$INSTALLED") || {
      echo "  Could not read the existing CoSpace skill in $DESTINATION." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    }
    if cmp -s "$SKILL_TEMP" "$INSTALLED"; then
      marker_hash=
      marker_status=0
      marker_hash=$(read_skill_marker "$SKILL_MARKER") || marker_status=$?
      if [ "$marker_status" -eq 2 ]; then
        echo "  Could not read the existing CoSpace skill install marker for $AGENT_DIR; the existing skill and marker were left unchanged." >&2
        SKILL_FAILED=$((SKILL_FAILED + 1))
        continue
      fi
      if [ "$marker_status" -eq 0 ] && [ "$marker_hash" = "$ACTUAL_SKILL" ]; then
        echo "  CoSpace skill is current for $AGENT_DIR"
        SKILL_CURRENT_COUNT=$((SKILL_CURRENT_COUNT + 1))
      elif write_skill_marker "$DESTINATION" "$ACTUAL_SKILL"; then
        echo "  CoSpace skill is current for $AGENT_DIR"
        SKILL_CURRENT_COUNT=$((SKILL_CURRENT_COUNT + 1))
      else
        echo "  CoSpace skill content is current for $AGENT_DIR, but the install marker could not be recorded." >&2
        SKILL_FAILED=$((SKILL_FAILED + 1))
      fi
      continue
    fi
    marker_hash=
    marker_status=0
    marker_hash=$(read_skill_marker "$SKILL_MARKER") || marker_status=$?
    if [ "$marker_status" -eq 2 ]; then
      echo "  Could not read the existing CoSpace skill install marker for $AGENT_DIR; the existing skill and marker were left unchanged." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    fi
    if [ "$marker_status" -ne 0 ] || [ "$marker_hash" != "$EXISTING_SKILL" ]; then
      echo "  Kept the existing CoSpace skill for $AGENT_DIR: it was edited or its install marker is missing or invalid; the existing skill was left unchanged." >&2
      SKILL_SKIPPED=$((SKILL_SKIPPED + 1))
      continue
    fi
    SKILL_MARKER_BACKUP=$(mktemp "$TEMP_DIR/skill-marker.XXXXXX") || {
      echo "  Could not save the existing CoSpace skill marker for $AGENT_DIR; the existing skill was left unchanged." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    }
    if ! cp "$SKILL_MARKER" "$SKILL_MARKER_BACKUP"; then
      echo "  Could not save the existing CoSpace skill marker for $AGENT_DIR; the existing skill was left unchanged." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    fi
    if SKILL_BACKUP=$(backup_skill_file "$DESTINATION" "$INSTALLED"); then
      echo "  Kept the previous skill at $SKILL_BACKUP" >&2
    else
      echo "  Kept the existing CoSpace skill for $AGENT_DIR: a backup could not be verified; the existing skill was left unchanged." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    fi
    if ! write_skill_file "$SKILL_TEMP" "$INSTALLED" "$ACTUAL_SKILL"; then
      echo "  Kept the existing CoSpace skill for $AGENT_DIR: the replacement could not be written; the existing skill was left unchanged." >&2
      SKILL_FAILED=$((SKILL_FAILED + 1))
      continue
    fi
    if write_skill_marker "$DESTINATION" "$ACTUAL_SKILL"; then
      echo "  Installed the CoSpace skill for $AGENT_DIR"
      SKILL_INSTALLED=$((SKILL_INSTALLED + 1))
    else
      echo "  Could not record the CoSpace skill install marker in $DESTINATION; restoring the previous skill." >&2
      restore_failed=0
      if ! cp "$SKILL_MARKER_BACKUP" "$SKILL_MARKER"; then
        echo "  Could not restore the previous CoSpace skill marker for $AGENT_DIR." >&2
        restore_failed=1
      fi
      if ! write_skill_file "$SKILL_BACKUP" "$INSTALLED" "$EXISTING_SKILL"; then
        echo "  Could not restore the previous CoSpace skill for $AGENT_DIR; the backup remains at $SKILL_BACKUP." >&2
        restore_failed=1
      fi
      if [ "$restore_failed" -eq 0 ]; then
        echo "  Restored the previous CoSpace skill for $AGENT_DIR; rerun after fixing the marker write." >&2
      fi
      SKILL_FAILED=$((SKILL_FAILED + 1))
    fi
  done
  print_skill_summary
  if [ "$SKILL_SOURCE_FAILED" -ne 0 ] || [ "$SKILL_FAILED" -ne 0 ]; then
    return 1
  fi
  return 0
}
echo
echo "Companion $VERSION is installed at $TARGET_BIN"
SKILL_STATUS=0
install_skill || SKILL_STATUS=$?
echo
if [ "$SKILL_STATUS" -ne 0 ]; then
  echo 'Companion binary and browser registration completed, but the CoSpace skill installation was incomplete.' >&2
  echo 'Fix the reported Skill problems and rerun this installer to retry the Skill; the binary and browser registration are already complete.' >&2
  exit 1
fi
echo 'Companion binary and browser registration completed.'
cat <<TEXT
The MCP configuration printed above is not installed automatically; the assistant's MCP entry is still unconfigured, and this installer does not modify an existing mcp.json.
Next steps:
  1. Merge the MCP configuration printed above into your assistant, keeping other servers.
  2. Restart the assistant.
  3. Open the CoSpace popup and confirm the bridge is connected.

Rebuild a managed registration: "$BIN_LINK" install-host --extension-id <id>
Troubleshoot with: "$BIN_LINK" doctor
TEXT
