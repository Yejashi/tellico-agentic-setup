#!/bin/sh
set -eu

config_home=${XDG_CONFIG_HOME:-"$HOME/.config"}
config_dir="$config_home/tellico-qwen"
gateway_dir="$config_home/tellico-gateway"
# TELLICO_BIN_DIR: a staged install made with install.sh's override.
bin_dir=${TELLICO_BIN_DIR:-"$HOME/.local/bin"}
lib_dir="$HOME/.local/lib/tellico-gateway"
systemd_dir="$config_home/systemd/user"
unit_name=tellico-qwen-tunnel.service
gateway_unit=tellico-gateway.service
remote_dir="$config_home/tellico-remote"
relay_dir="$config_home/tellico-relay"
relay_lib="$HOME/.local/lib/tellico-relay"
relay_unit=tellico-relay.service
remote_unit=tellico-remote.service

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user disable --now "$unit_name" >/dev/null 2>&1 || true
  systemctl --user disable --now "$gateway_unit" >/dev/null 2>&1 || true
  systemctl --user disable --now "$remote_unit" >/dev/null 2>&1 || true
  systemctl --user disable --now "$relay_unit" >/dev/null 2>&1 || true
fi

if [ -x "$bin_dir/tellico-qwen-tunnel" ]; then
  "$bin_dir/tellico-qwen-tunnel" stop >/dev/null 2>&1 || true
fi

# install.sh added a "tellico" OpenCode instance to t3code's settings, and
# older installs a "tellico-frontier" one too (the frontier lead, retired on
# 2026-12-15). Each goes only while it still runs this setup's
# opencode-tellico; the rest of the file, and an instance the user repointed,
# are theirs. Legacy frontier and savings files below are listed for the same
# reason: an install made before the removal may still have them.
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
t3code_settings="${T3CODE_HOME:-"$HOME/.t3"}/userdata/settings.json"
if [ -f "$t3code_settings" ] && [ -r "$script_dir/lib/checks.sh" ]; then
  # shellcheck disable=SC1091
  . "$script_dir/lib/checks.sh"
  tellico_t3code_instance remove "$t3code_settings" "$bin_dir/opencode-tellico" ||
    echo "Could not edit $t3code_settings; remove its \"tellico\" provider by hand." >&2
  tellico_t3code_instance remove "$t3code_settings" "$bin_dir/opencode-tellico" tellico-frontier ||
    echo "Could not edit $t3code_settings; remove its \"tellico-frontier\" provider by hand." >&2
fi

rm -f \
  "$bin_dir/opencode-tellico" \
  "$bin_dir/pi-tellico" \
  "$bin_dir/crush-tellico" \
  "$bin_dir/claude-tellico" \
  "$bin_dir/codex-tellico" \
  "$bin_dir/tellico-savings" \
  "$bin_dir/tellico-staff" \
  "$bin_dir/hermes-tellico" \
  "$bin_dir/tellico-qwen-tunnel" \
  "$bin_dir/tellico-look" \
  "$systemd_dir/$unit_name" \
  "$config_dir/api-key" \
  "$config_dir/client.env" \
  "$config_dir/opencode.json" \
  "$config_dir/prompts/core.md" \
  "$config_dir/prompts/core-extended.md" \
  "$config_dir/prompts/roles/build.md" \
  "$config_dir/prompts/roles/orchestrate.md" \
  "$config_dir/prompts/roles/worker.md" \
  "$config_dir/prompts/orchestrate.md" \
  "$config_dir/prompts/worker.md" \
  "$config_dir/prompts/build.md" \
  "$config_dir/prompts/frontier.md" \
  "$config_dir/prompts/frontier-mcp.md" \
  "$config_dir/mcp/tellico_workers_mcp.py" \
  "$config_dir/savings/tellico_savings.py" \
  "$config_dir/frontier/run_staff.py" \
  "$config_dir/lib/checks.sh" \
  "$config_dir/tui.json" \
  "$config_dir/plugins/secret-guard.js" \
  "$config_dir/plugins/dispatch-balance.js" \
  "$config_dir/plugins/secret-guard/index.js" \
  "$config_dir/plugins/secret-guard/package.json" \
  "$config_dir/plugins/dispatch-balance/index.js" \
  "$config_dir/plugins/dispatch-balance/package.json" \
  "$config_dir/plugins/compaction-guard/index.js" \
  "$config_dir/plugins/compaction-guard/package.json" \
  "$config_dir/plugins/tui/subagent-watch.js" \
  "$config_dir/plugins/tui-v2/subagents/tui.js" \
  "$config_dir/plugins/tui-v2/subagents/package.json" \
  "$config_dir/pi/models.json" \
  "$config_dir/pi/settings.json" \
  "$config_dir/pi/APPEND_SYSTEM.md" \
  "$config_dir/pi/extensions/secret-guard/index.js" \
  "$config_dir/pi/extensions/secret-guard/package.json" \
  "$config_dir/pi/extensions/tellico-guards/index.js" \
  "$config_dir/pi/extensions/tellico-guards/package.json" \
  "$config_dir/crush/tellico.crushrc" \
  "$config_dir/crush/hooks/secret-guard.sh" \
  "$config_dir/crush/hooks/fetch-guard.sh" \
  "$config_dir/hermes/node0/config.yaml" \
  "$config_dir/hermes/node1/config.yaml" \
  "$bin_dir/tellico-gateway" \
  "$lib_dir/tellico_gateway.py" \
  "$systemd_dir/$gateway_unit" \
  "$gateway_dir/gateway.env" \
  "$config_dir/plugins/remote-control/index.js" \
  "$config_dir/plugins/remote-control/protocol.js" \
  "$config_dir/plugins/remote-control/package.json" \
  "$config_dir/plugins/loop-guard/index.js" \
  "$config_dir/plugins/loop-guard/detector.js" \
  "$config_dir/plugins/loop-guard/stall.js" \
  "$config_dir/plugins/loop-guard/package.json" \
  "$config_dir/plugins/disk-guard/index.js" \
  "$config_dir/plugins/disk-guard/package.json" \
  "$config_dir/plugins/tellico-roles/index.js" \
  "$config_dir/plugins/tellico-roles/package.json" \
  "$config_dir/plugins/tellico-git-guard/index.js" \
  "$config_dir/plugins/tellico-git-guard/judge.js" \
  "$config_dir/plugins/tellico-git-guard/package.json" \
  "$config_dir/plugins/tellico-orientation/index.js" \
  "$config_dir/plugins/tellico-orientation/detect.js" \
  "$config_dir/plugins/tellico-orientation/package.json" \
  "$config_dir/plugins/tellico-edit-check/index.js" \
  "$config_dir/plugins/tellico-edit-check/check.js" \
  "$config_dir/plugins/tellico-edit-check/package.json" \
  "$config_dir/plugins/tellico-markup-scrub/index.js" \
  "$config_dir/plugins/tellico-markup-scrub/package.json" \
  "$config_dir/plugins/frontier-guard/index.js" \
  "$config_dir/plugins/frontier-guard/package.json" \
  "$bin_dir/tellico-relay" \
  "$relay_lib/tellico_relay.py" \
  "$systemd_dir/$relay_unit" \
  "$relay_dir/relay.env" \
  "$bin_dir/tellico-remote" \
  "$systemd_dir/$remote_unit" \
  "$remote_dir/remote.env" \
  "$remote_dir/password.bcrypt" \
  "$config_dir/magic-context.jsonc"

rm -rf "$relay_lib/web"
# The retired frontier lead's state (2026-12-15): the savings ledger, its
# models.dev price cache, and the frontier staff, which was vendored whole and
# kept only its own telemetry under the state directory. The staff's
# libraries under $config_dir/staff are the user's, and stay.
tellico_state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/tellico-qwen"
tellico_cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/tellico-qwen"
rm -f "$tellico_state_dir/savings-ledger.json" "$tellico_state_dir/savings-pushed.json" \
  "$tellico_state_dir/savings.html" "$tellico_cache_dir/models-dev.json"
rm -rf "$config_dir/frontier/staff" "$config_dir/frontier/__pycache__" \
  "$config_dir/plugins/frontier-staff" "$config_dir/plugins/tui-v2/staff" "$tellico_state_dir/staff"
rmdir "$config_dir/frontier" "$tellico_state_dir" "$tellico_cache_dir" 2>/dev/null || true
rmdir "$relay_lib" "$config_dir/plugins/remote-control" "$config_dir/plugins/loop-guard" "$config_dir/plugins/disk-guard" "$config_dir/plugins/frontier-guard" "$config_dir/plugins/tellico-roles" \
  "$config_dir/plugins/tellico-git-guard" "$config_dir/plugins/tellico-orientation" \
  "$config_dir/plugins/tellico-edit-check" "$config_dir/plugins/tellico-markup-scrub" 2>/dev/null || true

# install.sh pointed Magic Context's user-level config path at the copy above
# with a symlink. Remove only a symlink, and only ours; a file of the user's
# own at that path was never touched by the installer.
magic_context_link="$config_home/cortexkit/magic-context.jsonc"
if [ -L "$magic_context_link" ] &&
  [ "$(readlink "$magic_context_link")" = "$config_dir/magic-context.jsonc" ]; then
  rm -f "$magic_context_link"
  rmdir "$config_home/cortexkit" 2>/dev/null || true
fi

# install.sh appended one marked line to the user's own crushrc. Take out that
# line and the comment above it, and nothing else: the rest of the file is
# theirs. The file is only removed if this made it empty.
crushrc="$config_home/crush/crushrc"
if [ -f "$crushrc" ] && grep -qF "$config_dir/crush/tellico.crushrc" "$crushrc"; then
  crushrc_tmp="$crushrc.tellico-uninstall.$$"
  if sed \
    -e "\|^source \"$config_dir/crush/tellico.crushrc\"\$|d" \
    -e '/^# Added by tellico-agentic-setup install\.sh$/d' \
    "$crushrc" >"$crushrc_tmp"; then
    mv "$crushrc_tmp" "$crushrc"
    echo "Removed the Tellico line from $crushrc."
    if [ ! -s "$crushrc" ] || ! grep -q '[^[:space:]]' "$crushrc"; then
      rm -f "$crushrc"
      rmdir "$config_home/crush" 2>/dev/null || true
    fi
  else
    rm -f "$crushrc_tmp"
    echo "Could not edit $crushrc; remove the Tellico source line by hand." >&2
  fi
fi

# The isolated OpenCode config directory: its empty AGENTS.md, and the links
# opencode-tellico made to the user's own TUI settings (links only, so the
# user's files are untouched). Anything OpenCode wrote there is left, and so
# is the directory then.
opencode_home="$config_dir/opencode-home"
for tellico_ui in cli.json tui-preferences.jsonc themes; do
  if [ -L "$opencode_home/$tellico_ui" ]; then
    rm -f "$opencode_home/$tellico_ui"
  fi
done
if [ -f "$opencode_home/AGENTS.md" ] && [ ! -s "$opencode_home/AGENTS.md" ]; then
  rm -f "$opencode_home/AGENTS.md"
fi
# This setup's skills are the tellico-* ones; a skill of any other name there
# was put there by someone else and stays.
for skill_dir in "$opencode_home/skills"/tellico-*; do
  [ -d "$skill_dir" ] || continue
  rm -f "$skill_dir/SKILL.md"
  rmdir "$skill_dir" 2>/dev/null || true
done
rmdir "$opencode_home/skills" "$opencode_home" 2>/dev/null || true

rm -rf "$lib_dir/__pycache__"
rmdir "$lib_dir" 2>/dev/null || true
rmdir "$config_dir/prompts/roles" 2>/dev/null || true
rmdir "$config_dir/prompts" 2>/dev/null || true
rmdir "$config_dir/mcp" 2>/dev/null || true
rmdir "$config_dir/savings" 2>/dev/null || true
rmdir "$config_dir/lib" 2>/dev/null || true
rmdir "$config_dir/plugins/tui" 2>/dev/null || true
rmdir "$config_dir/plugins/tui-v2/subagents" 2>/dev/null || true
rmdir "$config_dir/plugins/tui-v2" 2>/dev/null || true
rmdir "$config_dir/plugins/secret-guard" 2>/dev/null || true
rmdir "$config_dir/plugins/dispatch-balance" 2>/dev/null || true
rmdir "$config_dir/plugins/compaction-guard" 2>/dev/null || true
rmdir "$config_dir/pi/extensions/secret-guard" 2>/dev/null || true
rmdir "$config_dir/pi/extensions/tellico-guards" 2>/dev/null || true
for skill_dir in "$config_dir/pi/skills"/tellico-*; do
  [ -d "$skill_dir" ] || continue
  rm -f "$skill_dir/SKILL.md"
  rmdir "$skill_dir" 2>/dev/null || true
done
rmdir "$config_dir/pi/skills" 2>/dev/null || true
rmdir "$config_dir/pi/extensions" 2>/dev/null || true
# Pi installs the packages pi/settings.json names (Magic Context) under its
# agent directory, which is this setup's own, so the copy is ours to remove.
rm -rf "$config_dir/pi/npm"
# Sessions live under $XDG_DATA_HOME/tellico-qwen, not here, so removing this
# directory never deletes a transcript. It is left in place deliberately.
rmdir "$config_dir/pi" 2>/dev/null || true
rmdir "$config_dir/crush/hooks" 2>/dev/null || true
# Only the overlay directories this setup rendered. The user's own Hermes home
# is never touched by install.sh, so there is nothing of theirs to restore
# here -- unlike crushrc above.
rmdir "$config_dir/hermes/node0" 2>/dev/null || true
rmdir "$config_dir/hermes/node1" 2>/dev/null || true
rmdir "$config_dir/hermes" 2>/dev/null || true
rmdir "$config_dir/crush" 2>/dev/null || true
rmdir "$config_dir/plugins" 2>/dev/null || true
rmdir "$config_dir" 2>/dev/null || true

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user daemon-reload
fi

echo 'Tellico OpenCode client removed.'

# The keys file is five people's credentials, not this repository's state, so
# removing it is always a deliberate act.
if [ -s "$relay_dir/tokens" ]; then
  echo
  echo "Kept $relay_dir/tokens: phones signed in to the relay. They stop working"
  echo 'once the relay is gone; delete it yourself to sign them out sooner.'
fi

if [ -d "$config_dir/staff" ]; then
  echo
  echo "Kept $config_dir/staff: the retired frontier staff's libraries, which"
  echo 'may hold notes of your own. Delete it yourself if you no longer need them.'
fi

if [ -s "$remote_dir/password" ]; then
  echo
  echo "Kept $remote_dir/password, which a paired phone may still use."
  echo 'Delete it yourself once the reverse proxy no longer points here.'
fi

if [ -s "$gateway_dir/keys" ]; then
  echo
  echo "Kept $gateway_dir/keys, which still holds the gateway's user keys."
  echo 'Delete it yourself if the gateway is gone for good.'
  if command -v tailscale >/dev/null 2>&1 &&
    tailscale funnel status 2>/dev/null | grep -q '^https://'; then
    echo 'A Tailscale Funnel is still published; turn it off with:'
    echo '  tailscale funnel reset'
  fi
fi
