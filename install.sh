#!/usr/bin/env bash
# Installs the gate CLI, skill and plugin into the current user's OpenCode setup.
# It does not edit opencode.json or AGENTS.md; use --print-config for the entry.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PREFIX="${PREFIX:-$HOME/.local}"
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"

BIN_DIR="$PREFIX/bin"
SKILL_DIR="$CONFIG/skills/gate"
PLUGIN_DIR="$CONFIG/plugins/gh-gate"

config_entry() { printf '{\n  "plugins": ["%s"]\n}\n' "$PLUGIN_DIR"; }

if [ "${1:-}" = "--print-config" ]; then
  config_entry
  exit 0
fi

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$BIN_DIR/gate"
  rm -f "$SKILL_DIR/SKILL.md"
  rm -f "$PLUGIN_DIR/index.ts"
  rmdir "$SKILL_DIR" "$PLUGIN_DIR" 2>/dev/null || true
  echo "removed gate CLI, skill and plugin from $PREFIX and $CONFIG"
  echo "also drop the gh-gate entry from $CONFIG/opencode.json"
  exit 0
fi

missing=""
for c in bash jq gh; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
[ -n "$missing" ] && { echo "missing required commands:$missing" >&2; exit 1; }

bash -c 'test "${BASH_VERSINFO[0]}" -ge 4' || { echo "bash 4+ required" >&2; exit 1; }

mkdir -p "$BIN_DIR" "$SKILL_DIR" "$PLUGIN_DIR"
install -m 0755 "$HERE/bin/gate" "$BIN_DIR/gate"
install -m 0644 "$HERE/skills/gate/SKILL.md" "$SKILL_DIR/SKILL.md"
install -m 0644 "$HERE/plugin/gh-gate/index.ts" "$PLUGIN_DIR/index.ts"

echo "installed:"
echo "  $BIN_DIR/gate"
echo "  $SKILL_DIR/SKILL.md"
echo "  $PLUGIN_DIR/index.ts"
echo
echo "add this to $CONFIG/opencode.json:"
echo
config_entry
echo
echo "optional: append $HERE/agents/AGENTS.md.snippet to $CONFIG/AGENTS.md"
