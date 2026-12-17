#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ssh_host=${TELLICO_SSH_HOST:-tellico}
port0=${TELLICO_QWEN_PORT0:-18080}
port1=${TELLICO_QWEN_PORT1:-18081}
remote_key_path=${TELLICO_REMOTE_KEY_PATH:-/data/gclab/qwen38/secrets/api-key}
start_client=true
fix_path=false
# Empty until a flag, a previous install, or the user chooses one.
mode=
gateway_url=
api_key_file=
ssh_identity=${TELLICO_SSH_IDENTITY:-}
# Empty means "keep what this device had", which is off on a first install.
remote_control=
# Empty means "keep what this device had", which is on on a first install.
t3code=

config_home=${XDG_CONFIG_HOME:-"$HOME/.config"}
config_dir="$config_home/tellico-qwen"

# The gateway this repository is set up for, so a user needs only a key. An
# operator running their own gateway edits that one file; --gateway-url and
# TELLICO_GATEWAY_URL still win over it.
default_gateway_url=${TELLICO_GATEWAY_URL:-}
if [ -z "$default_gateway_url" ] && [ -r "$script_dir/config/gateway-url" ]; then
  default_gateway_url=$(sed -e 's/[[:space:]]*$//' -e '/^$/d' -e '1q' \
    "$script_dir/config/gateway-url")
fi

usage() {
  cat <<'EOF'
usage: ./install.sh [--gateway-url URL [--api-key-file PATH]]
                    [--ssh-host HOST] [--port0 PORT] [--port1 PORT]
                    [--remote-key-path PATH] [--fix-path] [--no-start]
                    [--remote-control | --no-remote-control]

Installs the Tellico OpenCode client for the current user, in one of two
modes. Run with no mode flag and it asks which one you want.

Gateway mode needs only an API key: no SSH, no cluster account, no tunnel.
The gateway URL is built in, so the key is the only thing to have at hand.

Tunnel mode forwards the private cluster endpoints over your own SSH
connection, and needs a Tellico account with an authorized key.

Both modes give the same dual-node session with the same two workers.

  --gateway        Gateway mode against the built-in URL
  --ssh, --tunnel  Tunnel mode over your own SSH connection
  --gateway-url URL
                   Gateway mode against a different base URL, for example
                   https://host.example.ts.net/v1
  --api-key-file PATH
                   File holding the gateway API key. Without it the key is
                   read from standard input when piped, or prompted for.
  --ssh-host HOST  SSH hostname or config alias (default: tellico)
  --ssh-identity PATH
                   Private key to authenticate with, passed as IdentityFile
                   with IdentitiesOnly. Use this when ~/.ssh/config names a
                   key ssh cannot use and you cannot edit it, which is the
                   case when home-manager or NixOS generates it.
  --remote-key-path PATH
                   Path to the model API key on the cluster
                   (default: /data/gclab/qwen38/secrets/api-key).
                   Set this when connecting under your own cluster account.
  --port0 PORT     Local port for tellico-compute0 (default: 18080)
  --port1 PORT     Local port for tellico-compute1 (default: 18081)
  --fix-path       Add ~/.local/bin to PATH in the login shell's profile,
                   if it is not there already
  --no-start       Install the files only: skip the connectivity checks, the
                   tunnel, and validation. Useful before this device has been
                   authorized on Tellico.
  --remote-control
                   Let every session on this device be followed and steered
                   from a phone: open the gateway's /tellico/ page and sign in
                   with your gateway key. Off by default; --no-remote-control
                   turns it off again. A rerun keeps the last choice.
  --no-t3code      Do not add a Tellico provider to t3code, and take out the
                   one an earlier install added. By default, when t3code has
                   been opened on this device, its settings get a "Tellico"
                   OpenCode instance that runs opencode-tellico with
                   build-tellico as its build agent. --t3code puts it back. A
                   rerun keeps the last choice.
  -h, --help       Show this help

environment:
  TELLICO_BIN_DIR  Install the commands here instead of ~/.local/bin, for
                   a staged install beside the live one (with XDG_CONFIG_HOME
                   pointing elsewhere too). doctor.sh and uninstall.sh read it.
EOF
}

while [ "$#" -gt 0 ]; do
  case $1 in
    --gateway)
      mode=gateway
      shift
      ;;
    --ssh|--tunnel)
      mode=tunnel
      shift
      ;;
    --gateway-url)
      [ "$#" -ge 2 ] || { echo 'install: --gateway-url requires a value' >&2; exit 2; }
      mode=gateway
      gateway_url=$2
      shift 2
      ;;
    --api-key-file)
      [ "$#" -ge 2 ] || { echo 'install: --api-key-file requires a value' >&2; exit 2; }
      api_key_file=$2
      shift 2
      ;;
    --ssh-host)
      [ "$#" -ge 2 ] || { echo 'install: --ssh-host requires a value' >&2; exit 2; }
      ssh_host=$2
      shift 2
      ;;
    --ssh-identity)
      [ "$#" -ge 2 ] || { echo 'install: --ssh-identity requires a value' >&2; exit 2; }
      ssh_identity=$2
      shift 2
      ;;
    --port0)
      [ "$#" -ge 2 ] || { echo 'install: --port0 requires a value' >&2; exit 2; }
      port0=$2
      shift 2
      ;;
    --port1)
      [ "$#" -ge 2 ] || { echo 'install: --port1 requires a value' >&2; exit 2; }
      port1=$2
      shift 2
      ;;
    --remote-key-path)
      [ "$#" -ge 2 ] || { echo 'install: --remote-key-path requires a value' >&2; exit 2; }
      remote_key_path=$2
      shift 2
      ;;
    --fix-path)
      fix_path=true
      shift
      ;;
    --no-start)
      start_client=false
      shift
      ;;
    --remote-control)
      remote_control=1
      shift
      ;;
    --no-remote-control)
      remote_control=0
      shift
      ;;
    --t3code)
      t3code=1
      shift
      ;;
    --no-t3code)
      t3code=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "install: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# A device that is already installed keeps its mode unless asked to change,
# so rerunning install.sh after a git pull never switches it by accident.
recorded_mode=
if [ -r "$config_dir/client.env" ]; then
  recorded_mode=$(sed -n "s/^TELLICO_MODE='\(.*\)'$/\1/p" "$config_dir/client.env")
  if [ -z "$remote_control" ]; then
    remote_control=$(sed -n "s/^TELLICO_REMOTE_CONTROL='\(.*\)'$/\1/p" "$config_dir/client.env")
  fi
  if [ -z "$t3code" ]; then
    t3code=$(sed -n "s/^TELLICO_T3CODE_INSTANCE='\(.*\)'$/\1/p" "$config_dir/client.env")
  fi
fi
[ "$remote_control" = 1 ] || remote_control=0
[ "$t3code" = 0 ] || t3code=1

# Echoes a mode name. Takes one too, so that an answer and a fallback on EOF
# cannot disagree about what the default meant.
choose_mode() {
  default_mode=$1
  case $default_mode in
    gateway) default_choice=1 ;;
    *) default_choice=2 ;;
  esac
  echo 'How should this device reach the Tellico models?' >&2
  echo >&2
  echo '  1) API key     no SSH and no cluster account. You need a key from' >&2
  echo '                 whoever runs the gateway, and nothing else.' >&2
  echo '  2) SSH tunnel  for a Tellico account with an authorized key.' >&2
  echo >&2
  while :; do
    printf 'Choice [%s]: ' "$default_choice" >&2
    if ! IFS= read -r reply; then
      printf '%s\n' "$default_mode"
      return 0
    fi
    [ -n "$reply" ] || reply=$default_choice
    case $reply in
      1|api|key|gateway)
        printf 'gateway\n'
        return 0
        ;;
      2|ssh|tunnel)
        printf 'tunnel\n'
        return 0
        ;;
      *)
        echo 'Enter 1 or 2.' >&2
        ;;
    esac
  done
}

# A key file is only meaningful to gateway mode, so it names the mode too.
if [ -z "$mode" ] && [ -n "$api_key_file" ]; then
  mode=gateway
fi

if [ -z "$mode" ]; then
  if [ -n "$recorded_mode" ]; then
    mode=$recorded_mode
  elif [ -t 0 ]; then
    case $(choose_mode gateway) in
      gateway) mode=gateway ;;
      *) mode=tunnel ;;
    esac
    echo >&2
  else
    # Nobody to ask and nothing recorded: keep the historical default.
    mode=tunnel
  fi
fi

if [ "$mode" = gateway ] && [ -z "$gateway_url" ]; then
  gateway_url=$default_gateway_url
  if [ -z "$gateway_url" ]; then
    echo 'install: no gateway URL is configured for this checkout.' >&2
    echo 'Pass one with --gateway-url https://HOST/v1' >&2
    exit 2
  fi
fi

if [ "$mode" = tunnel ] && [ -n "$api_key_file" ]; then
  echo 'install: --api-key-file applies to gateway mode; pass --gateway too' >&2
  exit 2
fi

if [ "$mode" = gateway ]; then
  case $gateway_url in
    http://*|https://*) ;;
    *)
      echo 'install: --gateway-url must start with http:// or https://' >&2
      exit 2
      ;;
  esac
  case $gateway_url in
    *[\'\"\$\`]*|*' '*)
      echo 'install: --gateway-url may not contain quotes, spaces, $, or backticks' >&2
      exit 2
      ;;
  esac
  # Strip a trailing slash so joining /models or /node0 is predictable.
  gateway_url=${gateway_url%/}
  case $gateway_url in
    */v1) ;;
    *)
      echo "install: --gateway-url should end in /v1, got $gateway_url" >&2
      echo 'The operator hands out a base URL like https://HOST/v1.' >&2
      exit 2
      ;;
  esac
  case $gateway_url in
    https://*|http://127.0.0.1*|http://localhost*) ;;
    *)
      echo "install: warning: $gateway_url is plaintext HTTP, so the API key" >&2
      echo 'travels unencrypted. Ask the operator for an https:// URL.' >&2
      ;;
  esac
fi

case $ssh_host in
  ''|*[!A-Za-z0-9._:-]*)
    echo 'install: SSH host may contain only letters, digits, dot, underscore, colon, and hyphen' >&2
    exit 2
    ;;
esac

case $remote_key_path in
  /*) ;;
  *)
    echo 'install: --remote-key-path must be an absolute path' >&2
    exit 2
    ;;
esac
case $remote_key_path in
  *[\'\"\$\`]*|*' '*)
    echo 'install: --remote-key-path may not contain quotes, spaces, $, or backticks' >&2
    exit 2
    ;;
esac

validate_port() {
  port=$1
  label=$2
  case $port in
    ''|*[!0-9]*)
      echo "install: $label must be a numeric TCP port" >&2
      exit 2
      ;;
  esac
  if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    echo "install: $label must be between 1 and 65535" >&2
    exit 2
  fi
}

validate_port "$port0" port0
validate_port "$port1" port1
if [ "$port0" = "$port1" ]; then
  echo 'install: port0 and port1 must be different' >&2
  exit 2
fi

required_commands='ssh curl sed install opencode'
if [ "$mode" = gateway ]; then
  required_commands='curl sed install opencode'
fi

for command_name in $required_commands; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "install: required command not found: $command_name" >&2
    if [ "$command_name" = opencode ]; then
      echo 'Install OpenCode from https://opencode.ai/docs/ and retry.' >&2
    fi
    exit 1
  fi
done

if [ -n "$ssh_identity" ]; then
  case $ssh_identity in
    '~'/*) ssh_identity="$HOME/${ssh_identity#'~/'}" ;;
  esac
  if [ ! -r "$ssh_identity" ]; then
    echo "install: cannot read the key at $ssh_identity" >&2
    exit 2
  fi
  case $ssh_identity in
    *.pub)
      echo 'install: --ssh-identity wants the private key, not the .pub half.' >&2
      exit 2
      ;;
  esac
fi

TELLICO_REMOTE_KEY_PATH=$remote_key_path
TELLICO_SSH_IDENTITY=$ssh_identity
export TELLICO_REMOTE_KEY_PATH TELLICO_SSH_IDENTITY
. "$script_dir/lib/checks.sh"

if [ "$start_client" = true ] && [ "$mode" = tunnel ]; then
  if tellico_ssh_is_windows; then
    echo "install: ssh resolves to $(command -v ssh)" >&2
    echo 'This WSL session is using Windows ssh.exe, which does not share' >&2
    echo '~/.ssh or the agent with the Linux side, and cannot hold the' >&2
    echo 'tunnel control socket. Install the native client:' >&2
    echo '  sudo apt install openssh-client' >&2
    exit 1
  fi

  echo "Checking access to $ssh_host..."
  echo
  if ! tellico_preflight; then
    echo
    echo 'install: nothing was installed. Resolve the step above and rerun.' >&2
    echo 'Recheck at any time with ./doctor.sh, or install the files now' >&2
    echo 'and connect later with ./install.sh --no-start.' >&2
    exit 1
  fi
  echo
fi

# TELLICO_BIN_DIR installs the commands somewhere else, for a staged install
# beside a live one; doctor.sh and uninstall.sh read it too.
bin_dir=${TELLICO_BIN_DIR:-"$HOME/.local/bin"}
systemd_dir="$config_home/systemd/user"

# Each provider gets one base URL. In tunnel mode those are the forwarded
# loopback ports; in gateway mode they are the gateway's node-pinned paths, so
# the model ids, agents and display names stay identical between modes.
base_url0=$(tellico_base_url "$mode" "$gateway_url" 0 "$port0")
base_url1=$(tellico_base_url "$mode" "$gateway_url" 1 "$port1")
plugin_dir="$config_dir/plugins"
# Pi reads one directory for everything; bin/pi-tellico points
# PI_CODING_AGENT_DIR at this one.
pi_dir="$config_dir/pi"
# Crush discovers its own config by path and has no flag or variable to point
# elsewhere, so this fragment is sourced from the user's crushrc instead.
crush_dir="$config_dir/crush"
crushrc="$config_home/crush/crushrc"
# Hermes' config.yaml belongs to the user -- it holds their skills, auth and
# platform settings, and Hermes rewrites it from inside a session -- so this
# setup stays out of it and uses the managed scope instead. One overlay
# directory per lead node; see hermes/config.yaml.
hermes_dir="$config_dir/hermes"

mkdir -p "$config_dir/prompts/roles" "$config_dir/lib" "$plugin_dir/tui-v2/subagents" \
  "$plugin_dir/secret-guard" "$plugin_dir/dispatch-balance" \
  "$pi_dir/extensions/secret-guard" "$pi_dir/extensions/tellico-guards" "$pi_dir/skills" \
  "$crush_dir/hooks" "$hermes_dir/node0" "$hermes_dir/node1" "$bin_dir" \
  "$config_dir/opencode-home/skills"
chmod 700 "$config_dir"
# opencode-tellico points OPENCODE_CONFIG_DIR here, so a Tellico session reads
# this directory instead of the user's ~/.config/opencode (see "Isolation" in
# bin/opencode-tellico). The empty AGENTS.md shadows ~/.claude/CLAUDE.md;
# skills/ is for this setup's own skills. The launcher links the user's TUI
# settings in itself, at launch, so they follow the user's files.
if [ ! -e "$config_dir/opencode-home/AGENTS.md" ]; then
  : >"$config_dir/opencode-home/AGENTS.md"
fi

# In gateway mode the key comes from the operator rather than over SSH, so it
# is written here; tunnel mode fetches it in tellico-qwen-tunnel.
if [ "$mode" = gateway ]; then
  umask 077
  key_tmp="$config_dir/.api-key.tmp.$$"
  trap 'rm -f "$key_tmp"' EXIT HUP INT TERM
  if [ -n "$api_key_file" ]; then
    if [ ! -r "$api_key_file" ]; then
      echo "install: cannot read $api_key_file" >&2
      exit 1
    fi
    tr -d '\r\n' <"$api_key_file" >"$key_tmp"
  elif [ ! -t 0 ]; then
    tr -d '\r\n' >"$key_tmp"
  elif [ -s "$config_dir/api-key" ]; then
    # Rerunning after a git pull must not demand the key again. Replace it by
    # passing --api-key-file, or by piping a new one in.
    cat "$config_dir/api-key" >"$key_tmp"
    echo 'Keeping the API key already on this device.'
  else
    printf 'Gateway API key for %s: ' "$gateway_url" >&2
    stty -echo 2>/dev/null || true
    IFS= read -r key_input || key_input=
    stty echo 2>/dev/null || true
    printf '\n' >&2
    printf '%s' "$key_input" >"$key_tmp"
    key_input=
  fi
  if [ ! -s "$key_tmp" ]; then
    echo 'install: no API key was supplied.' >&2
    echo 'Pass one with --api-key-file PATH, pipe it in, or type it when asked.' >&2
    exit 1
  fi
  mv "$key_tmp" "$config_dir/api-key"
  chmod 600 "$config_dir/api-key"
  trap - EXIT HUP INT TERM
  umask 022
fi

config_tmp="$config_dir/.opencode.json.tmp.$$"
trap 'rm -f "$config_tmp"' EXIT HUP INT TERM
tellico_render_config "$script_dir/config/opencode.json" \
  "$base_url0" "$base_url1" "$plugin_dir" "$config_dir" >"$config_tmp"
mv "$config_tmp" "$config_dir/opencode.json"
chmod 600 "$config_dir/opencode.json"
trap - EXIT HUP INT TERM
install -m 644 "$script_dir/lib/checks.sh" "$config_dir/lib/checks.sh"
# Every Tellico agent's prompt is core.md (core-extended.md is appended for
# --prompt-set full); plugins/tellico-roles adds each agent's role tail from
# prompts/roles/. The per-agent prompts that came before them are removed.
install -m 600 "$script_dir/prompts/core.md" "$config_dir/prompts/core.md"
install -m 600 "$script_dir/prompts/core-extended.md" "$config_dir/prompts/core-extended.md"
for role in build orchestrate worker; do
  install -m 600 "$script_dir/prompts/roles/$role.md" "$config_dir/prompts/roles/$role.md"
done
rm -f "$config_dir/prompts/orchestrate.md" "$config_dir/prompts/worker.md" \
  "$config_dir/prompts/build.md"
# This setup's own skills, in two places: the isolated OpenCode config
# directory, where OpenCode 2.5.0 discovers <OPENCODE_CONFIG_DIR>/skills/<name>/SKILL.md
# (verified 2026-12-15), and pi's agent directory, where pi 1.1 discovers
# <agent-dir>/skills/ (its docs/configuration.md). The OpenCode copies are
# listed only in isolated sessions: TELLICO_ISOLATE=0 reads the user's own
# ~/.config/opencode instead, and nothing is installed there. A tellico-*
# skill this checkout no longer ships is taken out; any other skill in those
# directories is left alone.
for skills_root in "$config_dir/opencode-home/skills" "$pi_dir/skills"; do
  for skill_dir in "$skills_root"/tellico-*; do
    [ -d "$skill_dir" ] || continue
    if [ ! -f "$script_dir/skills/${skill_dir##*/}/SKILL.md" ]; then
      rm -f "$skill_dir/SKILL.md"
      rmdir "$skill_dir" 2>/dev/null || true
    fi
  done
  for skill_file in "$script_dir"/skills/*/SKILL.md; do
    [ -f "$skill_file" ] || continue
    skill_name=${skill_file%/SKILL.md}
    skill_name=${skill_name##*/}
    mkdir -p "$skills_root/$skill_name"
    install -m 644 "$skill_file" "$skills_root/$skill_name/SKILL.md"
  done
done
# The frontier lead -- a hosted model leading the Qwen workers -- is gone:
# first claude-tellico and codex-tellico (an MCP bridge, removed 2026-11-14),
# then frontier-tellico in OpenCode with its guard, its prompt,
# tellico-savings and the frontier staff (an MCP server, its plugin, its
# sidebar panel and tellico-staff; removed 2026-12-15). Clean up an install
# made while any of them existed, including the savings ledger, its
# models.dev price cache and the staff's telemetry. The staff's libraries
# under $config_dir/staff are the user's and stay.
tellico_state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/tellico-qwen"
rm -f "$bin_dir/claude-tellico" "$bin_dir/codex-tellico" \
  "$config_dir/mcp/tellico_workers_mcp.py" "$config_dir/prompts/frontier-mcp.md" \
  "$config_dir/prompts/frontier.md" "$bin_dir/tellico-savings" \
  "$config_dir/savings/tellico_savings.py" \
  "$plugin_dir/frontier-guard/index.js" "$plugin_dir/frontier-guard/package.json" \
  "$bin_dir/tellico-staff" "$config_dir/frontier/run_staff.py" \
  "$tellico_state_dir/savings-ledger.json" \
  "$tellico_state_dir/savings-pushed.json" \
  "$tellico_state_dir/savings.html" \
  "${XDG_CACHE_HOME:-$HOME/.cache}/tellico-qwen/models-dev.json"
# The staff was vendored whole, and its state directory held only its own
# telemetry, prefetch queue and spilled outputs, so those go whole too.
rm -rf "$config_dir/frontier/staff" "$config_dir/frontier/__pycache__" \
  "$plugin_dir/frontier-staff" "$plugin_dir/tui-v2/staff" "$tellico_state_dir/staff"
rmdir "$config_dir/mcp" "$config_dir/savings" "$config_dir/frontier" \
  "$plugin_dir/frontier-guard" 2>/dev/null || true
# OpenCode loads these itself, with its own bundled runtime: no npm install
# and no build step. They enforce what the prompts can only ask for. Each is a
# directory with a package.json because OpenCode 2 refuses a bare plugin file.
for plugin in secret-guard dispatch-balance disk-guard tellico-roles tellico-markup-scrub; do
  # A plugin new since the last install has no directory yet.
  mkdir -p "$plugin_dir/$plugin"
  install -m 644 "$script_dir/plugins/$plugin/index.js" "$plugin_dir/$plugin/index.js"
  install -m 644 "$script_dir/plugins/$plugin/package.json" "$plugin_dir/$plugin/package.json"
done
# These two have a second module each, so they are installed on their own.
# Remote control is inert unless opencode-tellico turns it on (relay/README.md);
# the loop guard is on unless TELLICO_LOOP_GUARD=0.
mkdir -p "$plugin_dir/remote-control" "$plugin_dir/loop-guard"
for file in index.js protocol.js package.json; do
  install -m 644 "$script_dir/plugins/remote-control/$file" "$plugin_dir/remote-control/$file"
done
for file in index.js detector.js stall.js package.json; do
  install -m 644 "$script_dir/plugins/loop-guard/$file" "$plugin_dir/loop-guard/$file"
done
# The git guard, orientation entry and edit check keep their logic in a second
# module so that index.js exports nothing but the plugin.
for plugin in tellico-git-guard:judge.js tellico-orientation:detect.js tellico-edit-check:check.js; do
  plugin_name=${plugin%%:*}
  mkdir -p "$plugin_dir/$plugin_name"
  for file in index.js "${plugin#*:}" package.json; do
    install -m 644 "$script_dir/plugins/$plugin_name/$file" "$plugin_dir/$plugin_name/$file"
  done
done
# Single-file plugins from an older install. Nothing names them any more.
rm -f "$plugin_dir/secret-guard.js" "$plugin_dir/dispatch-balance.js"
# OpenCode 1's pieces, from an install made before this setup became
# OpenCode 2 only (2026-12-15): its TUI config and vendored sidebar panel,
# and compaction-guard, whose only working half was OpenCode 1's.
rm -f "$config_dir/tui.json" "$plugin_dir/tui/subagent-watch.js" \
  "$plugin_dir/compaction-guard/index.js" "$plugin_dir/compaction-guard/package.json"
rmdir "$plugin_dir/tui" "$plugin_dir/compaction-guard" 2>/dev/null || true
# The subagent sidebar panel, a directory whose tui.js the launcher adds to
# the CLI config's plugin list; see bin/opencode-tellico.
install -m 644 "$script_dir/plugins/tui-v2/subagents/tui.js" "$plugin_dir/tui-v2/subagents/tui.js"
install -m 644 "$script_dir/plugins/tui-v2/subagents/package.json" "$plugin_dir/tui-v2/subagents/package.json"

# The pi harness. Its models.json names the API key as a command rather than a
# value, so the file itself carries no secret, but it is rendered and
# permissioned like opencode.json all the same.
pi_tmp="$pi_dir/.models.json.tmp.$$"
trap 'rm -f "$pi_tmp"' EXIT HUP INT TERM
tellico_render_config "$script_dir/pi/models.json" \
  "$base_url0" "$base_url1" "$plugin_dir" "$config_dir" >"$pi_tmp"
mv "$pi_tmp" "$pi_dir/models.json"
chmod 600 "$pi_dir/models.json"
trap - EXIT HUP INT TERM
install -m 600 "$script_dir/pi/settings.json" "$pi_dir/settings.json"
install -m 600 "$script_dir/pi/APPEND_SYSTEM.md" "$pi_dir/APPEND_SYSTEM.md"
install -m 644 "$script_dir/pi/extensions/secret-guard/index.js" \
  "$pi_dir/extensions/secret-guard/index.js"
install -m 644 "$script_dir/pi/extensions/secret-guard/package.json" \
  "$pi_dir/extensions/secret-guard/package.json"
# The git guard and edit check for pi. They import their logic from the
# OpenCode plugins in $plugin_dir, which this script installs above.
install -m 644 "$script_dir/pi/extensions/tellico-guards/index.js" \
  "$pi_dir/extensions/tellico-guards/index.js"
install -m 644 "$script_dir/pi/extensions/tellico-guards/package.json" \
  "$pi_dir/extensions/tellico-guards/package.json"
install -m 755 "$script_dir/bin/pi-tellico" "$bin_dir/pi-tellico"

# The Crush harness. Unlike the other two this one has to reach into a file
# the user owns: Crush merges ./.crushrc, ./crushrc and
# $XDG_CONFIG_HOME/crush/crushrc and has no config flag or variable, and
# relocating the search with XDG_CONFIG_HOME would also redirect every command
# the model runs. So one marked line is appended to the user's crushrc, and
# only if it is not already there. uninstall.sh takes it back out.
crush_tmp="$crush_dir/.tellico.crushrc.tmp.$$"
trap 'rm -f "$crush_tmp"' EXIT HUP INT TERM
tellico_render_config "$script_dir/crush/tellico.crushrc" \
  "$base_url0" "$base_url1" "$plugin_dir" "$config_dir" >"$crush_tmp"
mv "$crush_tmp" "$crush_dir/tellico.crushrc"
chmod 600 "$crush_dir/tellico.crushrc"
trap - EXIT HUP INT TERM
install -m 755 "$script_dir/crush/hooks/secret-guard.sh" \
  "$crush_dir/hooks/secret-guard.sh"
install -m 755 "$script_dir/crush/hooks/fetch-guard.sh" \
  "$crush_dir/hooks/fetch-guard.sh"
install -m 755 "$script_dir/bin/crush-tellico" "$bin_dir/crush-tellico"
crush_source_line="source \"$crush_dir/tellico.crushrc\""
if [ ! -e "$crushrc" ]; then
  mkdir -p "$config_home/crush"
  printf '# Added by tellico-agentic-setup install.sh\n%s\n' \
    "$crush_source_line" >"$crushrc"
  chmod 644 "$crushrc"
  echo "Created $crushrc, sourcing the Tellico providers."
elif grep -qF "$crush_dir/tellico.crushrc" "$crushrc"; then
  : # Already sourced; rerunning the installer must not append it twice.
else
  printf '\n# Added by tellico-agentic-setup install.sh\n%s\n' \
    "$crush_source_line" >>"$crushrc"
  echo "Added one line to $crushrc, sourcing the Tellico providers."
fi
install -m 755 "$script_dir/bin/opencode-tellico" "$bin_dir/opencode-tellico"

# The Hermes harness. Nothing of the user's own is touched: the overlay lives
# here and bin/hermes-tellico is the only thing that points Hermes at it, so a
# plain "hermes" keeps the user's own providers and settings. Rendered once per
# lead node, because the node is chosen by config keys rather than by a flag.
for hermes_node in 0 1; do
  hermes_tmp="$hermes_dir/node$hermes_node/.config.yaml.tmp.$$"
  trap 'rm -f "$hermes_tmp"' EXIT HUP INT TERM
  tellico_render_hermes_config "$script_dir/hermes/config.yaml" \
    "$base_url0" "$base_url1" "$config_dir" "$hermes_node" >"$hermes_tmp"
  mv "$hermes_tmp" "$hermes_dir/node$hermes_node/config.yaml"
  chmod 600 "$hermes_dir/node$hermes_node/config.yaml"
  trap - EXIT HUP INT TERM
done
install -m 755 "$script_dir/bin/hermes-tellico" "$bin_dir/hermes-tellico"

# t3code. It has no agent picker for OpenCode 2 and always runs the agent
# named "build", so it gets its own OpenCode instance that starts the server
# through opencode-tellico with TELLICO_T3CODE=1, which makes that build agent
# build-tellico (see bin/opencode-tellico). Only once t3code has been opened:
# before then it has no userdata directory, and a rerun after opening it adds
# the instance. t3code reloads its settings when the file changes, so a
# running t3code picks the instance up without a restart.
t3_home=${T3CODE_HOME:-"$HOME/.t3"}
t3code_settings="$t3_home/userdata/settings.json"
t3code_result=
if [ -d "$t3_home/userdata" ]; then
  if [ "$t3code" = 1 ]; then
    t3code_action=add
  else
    t3code_action=remove
  fi
  t3code_status=0
  tellico_t3code_instance "$t3code_action" "$t3code_settings" \
    "$bin_dir/opencode-tellico" || t3code_status=$?
  # Older installs also added "Tellico Frontier" (TELLICO_T3CODE=frontier),
  # retired on 2026-12-15. Removed whichever way t3code is set, and only while
  # it still runs this setup's launcher; a failure here is not t3code's
  # result, which is about the "Tellico" instance.
  tellico_t3code_instance remove "$t3code_settings" \
    "$bin_dir/opencode-tellico" tellico-frontier || true
  case $t3code_status in
    0) t3code_result=$t3code_action ;;
    2)
      echo "Skipped t3code: python3 is needed to edit $t3code_settings." >&2
      ;;
    *)
      echo "Skipped t3code: $t3code_settings is not valid JSON, or already" >&2
      echo 'has a "tellico" provider instance that is not OpenCode.' >&2
      ;;
  esac
fi

# Magic Context, which replaces native compaction in opencode-tellico and
# pi-tellico sessions by default. The plugin reads one user-level
# file, $XDG_CONFIG_HOME/cortexkit/magic-context.jsonc, and nothing points it
# elsewhere, so the installed copy lives with the rest of this setup and that
# path is a symlink to it. A file of the user's own there is left alone and
# wins: this setup has no claim on it. The symlink is replaced only when it is
# ours, and uninstall.sh removes only that.
install -m 600 "$script_dir/config/magic-context.jsonc" \
  "$config_dir/magic-context.jsonc"
magic_context_link="$config_home/cortexkit/magic-context.jsonc"
if [ -L "$magic_context_link" ] || [ ! -e "$magic_context_link" ]; then
  mkdir -p "$config_home/cortexkit"
  ln -sfn "$config_dir/magic-context.jsonc" "$magic_context_link"
else
  echo "Left $magic_context_link alone: it is not this setup's symlink, so"
  echo "Magic Context sessions use that file rather than the installed copy."
fi

# Codex as a Qwen harness was removed (it has no delegation tool, so it could
# not use the two workers); clean up that install's config.
rm -f "${CODEX_HOME:-$HOME/.codex}/tellico.config.toml"
install -m 755 "$script_dir/bin/tellico-qwen-tunnel" "$bin_dir/tellico-qwen-tunnel"
# A second pair of eyes: the Tellico models see images themselves since
# 2026-11-03; this asks one about a single image from a script or a shell.
install -m 755 "$script_dir/bin/tellico-look" "$bin_dir/tellico-look"

umask 077
env_tmp="$config_dir/.client.env.tmp.$$"
trap 'rm -f "$env_tmp"' EXIT HUP INT TERM
{
  printf "TELLICO_MODE='%s'\n" "$mode"
  # Recorded in tunnel mode too, so "opencode-tellico --connection gateway"
  # (and the VS Code extension) can reach the gateway without a reinstall.
  printf "TELLICO_GATEWAY_URL='%s'\n" "${gateway_url:-${default_gateway_url%/}}"
  printf "TELLICO_SSH_HOST='%s'\n" "$ssh_host"
  printf "TELLICO_QWEN_PORT0='%s'\n" "$port0"
  printf "TELLICO_QWEN_PORT1='%s'\n" "$port1"
  printf "TELLICO_REMOTE_KEY_PATH='%s'\n" "$remote_key_path"
  printf "TELLICO_SSH_IDENTITY='%s'\n" "$ssh_identity"
  # Read by opencode-tellico: publish sessions to the relay for the phone.
  printf "TELLICO_REMOTE_CONTROL='%s'\n" "$remote_control"
  # Read back by install.sh only. Not TELLICO_T3CODE: opencode-tellico sources
  # this file for --connection, and that variable would turn every such launch
  # into a t3code one.
  printf "TELLICO_T3CODE_INSTANCE='%s'\n" "$t3code"
} >"$env_tmp"
mv "$env_tmp" "$config_dir/client.env"
chmod 600 "$config_dir/client.env"
trap - EXIT HUP INT TERM

if [ "$mode" = tunnel ] &&
  command -v systemctl >/dev/null 2>&1 &&
  systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$systemd_dir"
  unit_tmp="$systemd_dir/.tellico-qwen-tunnel.service.tmp.$$"
  trap 'rm -f "$unit_tmp"' EXIT HUP INT TERM
  if [ -n "$ssh_identity" ]; then
    identity_opts="-o IdentityFile=$ssh_identity -o IdentitiesOnly=yes"
  else
    identity_opts=""
  fi
  sed \
    -e "s|__TELLICO_SSH_IDENTITY_OPTS__|$identity_opts|g" \
    -e "s|__TELLICO_SSH_HOST__|$ssh_host|g" \
    -e "s|__TELLICO_QWEN_PORT0__|$port0|g" \
    -e "s|__TELLICO_QWEN_PORT1__|$port1|g" \
    "$script_dir/systemd/tellico-qwen-tunnel.service.in" >"$unit_tmp"
  mv "$unit_tmp" "$systemd_dir/tellico-qwen-tunnel.service"
  trap - EXIT HUP INT TERM
  systemctl --user daemon-reload
  systemctl --user enable tellico-qwen-tunnel.service >/dev/null
fi

servers_ready=true
if [ "$start_client" = true ]; then
  echo 'Checking the installed OpenCode provider configuration...'
  if ! tellico_check_config "$config_dir/opencode.json"; then
    echo 'install: the installed OpenCode configuration is not usable' >&2
    echo 'Rerun install.sh from a clean checkout of this repository.' >&2
    exit 1
  fi

  # A missing allocation is a cluster state, not an installation failure.
  if [ "$mode" = gateway ]; then
    TELLICO_MODE=$mode
    TELLICO_GATEWAY_URL=$gateway_url
    echo 'Checking the gateway...'
    echo
    tellico_check_gateway "$config_dir/api-key" || servers_ready=false
  else
    "$bin_dir/tellico-qwen-tunnel" restart || servers_ready=false
  fi
fi

echo
echo 'Tellico OpenCode client installed successfully.'

case $t3code_result in
  add)
    echo
    echo 't3code: added a "Tellico" provider. Pick a tellico-0 or tellico-1 model'
    echo 'under it; its Build mode is build-tellico. A Tellico thread already open'
    echo 'keeps its old server until t3code is restarted.'
    ;;
  remove)
    echo
    echo "t3code: removed the Tellico provider, if this setup had added one."
    ;;
esac

if [ "$remote_control" = 1 ]; then
  relay_gateway=${gateway_url:-${default_gateway_url%/}}
  echo
  echo "Remote control is on: new sessions on this device can be followed and"
  echo "steered from ${relay_gateway%/v1}/tellico/ -- sign in with your gateway key."
  echo 'Sessions already running keep going as they were; they appear there once'
  echo 'they are started again.'
  if [ "$mode" = tunnel ] && [ ! -s "$config_dir/api-key.gateway" ]; then
    echo "It signs in with a gateway key, and this tunnel install has none yet:" >&2
    echo "  umask 077; printf '%s\\n' sk-tellico-... > $config_dir/api-key.gateway" >&2
  fi
fi

if [ "$bin_dir" != "$HOME/.local/bin" ]; then
  # A TELLICO_BIN_DIR install: the profile lines below are about
  # ~/.local/bin, so they would point at the wrong directory.
  if ! tellico_bin_on_path "$bin_dir"; then
    echo "Note: $bin_dir (TELLICO_BIN_DIR) is not on PATH; put it first on PATH"
    echo 'to run these commands rather than the ones in ~/.local/bin.'
  fi
elif ! tellico_bin_on_path; then
  profile=$(tellico_shell_profile)
  path_line=$(tellico_path_line)

  if tellico_profile_sets_path "$profile"; then
    echo "Note: $profile already adds $bin_dir to PATH, but this shell"
    echo 'predates it. Open a new terminal to pick the commands up.'
  elif [ "$fix_path" = true ]; then
    mkdir -p "$(dirname "$profile")"
    printf '\n# Added by tellico-agentic-setup\n%s\n' "$path_line" >>"$profile"
    echo "Added $bin_dir to PATH in $profile."
    echo 'Open a new terminal to pick the commands up.'
  else
    echo "Warning: $bin_dir is not on PATH, and $profile does not add it." >&2
    echo 'The installed commands will not be found. Fix it with:' >&2
    echo >&2
    echo '  ./install.sh --fix-path' >&2
    echo >&2
    echo 'or by hand:' >&2
    echo >&2
    echo "  echo '$path_line' >> $profile" >&2
  fi
elif [ "$fix_path" = true ]; then
  echo "$bin_dir is already on PATH; nothing to change."
fi

if [ "$start_client" != true ]; then
  echo
  echo 'Files only: the tunnel was not started and nothing was checked.'
  echo 'When this device can reach Tellico, run: ./doctor.sh'
  exit 0
fi

if [ "$servers_ready" != true ]; then
  if [ "$mode" = gateway ]; then
    echo
    echo 'The client is installed, but the step above has to be resolved'
    echo 'before a session will work.'
    exit 0
  fi
  echo
  echo 'The client is ready, but the model servers are not running yet.'
  echo 'They exist only while a Slurm allocation is active:'
  echo
  echo "  ssh $ssh_host qwen38-submit"
  echo "  ssh $ssh_host 'qwen38-status --wait'"
  echo '  tellico-qwen-tunnel restart'
  exit 0
fi

echo 'Start dual-node orchestration: opencode-tellico 0'
echo 'Alternative lead node:        opencode-tellico 1'
if [ "$mode" = gateway ]; then
  echo 'Check connectivity:           tellico-qwen-tunnel status'
  echo 'Diagnose problems:            ./doctor.sh'
  echo
  echo "This device is in gateway mode against $gateway_url."
  echo 'It uses no SSH and holds no cluster credential beyond your own API key.'
else
  echo 'Check connectivity:           tellico-qwen-tunnel status'
  echo 'Diagnose problems:            tellico-qwen-tunnel doctor'
fi
