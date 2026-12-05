#!/bin/bash
set -eu

if [ ! -d "$HOME/.workbuddy" ]; then
  echo 'CoSpace: WorkBuddy user directory was not found. Open WorkBuddy once and try again.' >&2
  exit 1
fi

# WorkBuddy may provide Node without adding it to the user's PATH.
installer_node=''
for candidate in "$HOME"/.workbuddy/binaries/node/versions/*/bin/node; do
  if [ -x "$candidate" ] && "$candidate" -e 'const [major,minor,patch]=process.versions.node.split(".").map(Number);process.exit(major>22||major===22&&(minor>22||minor===22&&patch>=2)?0:1)' >/dev/null 2>&1; then
    installer_node="$candidate"
    break
  fi
done
if [ -z "$installer_node" ]; then
  echo 'CoSpace: no WorkBuddy-managed Node.js >=22.22.2 was found. Open WorkBuddy, wait for its Node runtime setup to finish, and try again.' >&2
  exit 1
fi

"$installer_node" - "$@" <<'COSPACE_INSTALLER_JS'
/* COSPACE_INSTALLER_SOURCE */
COSPACE_INSTALLER_JS
