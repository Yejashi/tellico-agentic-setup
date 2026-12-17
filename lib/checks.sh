# Shared Tellico client checks.
#
# Sourced by install.sh, doctor.sh, and tellico-qwen-tunnel. The caller sets
# ssh_host before calling anything here. Every other value has a default that
# an environment variable can override.

# The key lives in the lab's shared space rather than the service owner's
# home directory, which is not traversable by other accounts.
: "${TELLICO_REMOTE_KEY_PATH:=/data/gclab/qwen38/secrets/api-key}"
: "${TELLICO_CONNECT_TIMEOUT:=15}"

# An explicit private key, for when ssh_config names one ssh cannot use and is
# itself not editable -- a home-manager or otherwise managed ~/.ssh/config.
: "${TELLICO_SSH_IDENTITY:=}"
tellico_identity_opts() {
  if [ -n "$TELLICO_SSH_IDENTITY" ]; then
    printf '%s' "-o IdentityFile=$TELLICO_SSH_IDENTITY -o IdentitiesOnly=yes"
  fi
}

# Who owns the Slurm allocation, and what the service job is called. Used to
# read the queue, which any account on the cluster may do.
: "${TELLICO_SERVICE_USER:=bbogale}"
: "${TELLICO_JOB_NAME:=qwen38-api}"

# Where the model servers answer, from the cluster's own network.
: "${TELLICO_COMPUTE_NODES:=tellico-compute0 tellico-compute1}"
: "${TELLICO_MODEL_PORT:=8000}"

tellico_status_line() {
  printf '  %-13s %-5s %s\n' "$1" "$2" "$3"
}

# user@hostname:port that "$ssh_host" actually resolves to, or empty.
tellico_ssh_target() {
  ssh -G "$ssh_host" 2>/dev/null | awk '
    $1 == "user" && u == "" { u = $2 }
    $1 == "hostname" && h == "" { h = $2 }
    $1 == "port" && p == "" { p = $2 }
    END { if (h != "") printf "%s@%s:%s\n", u, h, p }
  '
}

# Account "$ssh_host" logs in as, or empty.
tellico_ssh_account() {
  tellico_ssh_target | sed 's/@.*//'
}

# Private key this device would offer for "$ssh_host", or empty when it has
# none. ssh -G lists every candidate IdentityFile, including built-in defaults
# that need not exist. An entry may name either half of the pair -- ssh_config
# documents pointing IdentityFile at a public key, and real configs do -- so
# strip .pub before deciding which files are actually there.
tellico_device_key() {
  ssh -G "$ssh_host" 2>/dev/null | awk '$1 == "identityfile" { print $2 }' |
    while IFS= read -r tellico_identity; do
      case $tellico_identity in
        '~'/*) tellico_identity="$HOME/${tellico_identity#'~/'}" ;;
      esac
      tellico_identity=${tellico_identity%.pub}
      if [ -r "$tellico_identity" ] || [ -r "$tellico_identity.pub" ]; then
        printf '%s\n' "$tellico_identity"
        break
      fi
    done
}

# Path of the public key this device would offer, or empty when the device has
# no key at all or has only the private half.
tellico_device_pubkey() {
  tellico_found_key=$(tellico_device_key)
  [ -n "$tellico_found_key" ] || return 1
  [ -r "$tellico_found_key.pub" ] || return 1
  printf '%s\n' "$tellico_found_key.pub"
}

# The first IdentityFile for "$ssh_host" whose path ends in .pub, or empty.
# ssh reads any IdentityFile as a private key and holds it to private-key
# permissions, so naming the public half means no key is offered at all.
tellico_pub_identityfile() {
  ssh -G "$ssh_host" 2>/dev/null |
    awk '$1 == "identityfile" && $2 ~ /\.pub$/ { print $2; exit }'
}

# Where a key for "$ssh_host" belongs: the first IdentityFile the config names
# for it, or the usual default when it names none. Used to tell a device with
# no key where to put one, so ssh-keygen and the config agree.
tellico_intended_key() {
  tellico_intended=$(ssh -G "$ssh_host" 2>/dev/null |
    awk '$1 == "identityfile" { print $2; exit }')
  case $tellico_intended in
    '') tellico_intended="$HOME/.ssh/id_ed25519" ;;
    '~'/*) tellico_intended="$HOME/${tellico_intended#'~/'}" ;;
  esac
  printf '%s\n' "${tellico_intended%.pub}"
}

# Classifies one non-interactive SSH attempt. Sets tellico_probe_result to
# ok, dns, unreachable, hostkey, denied, or unknown.
#
# ControlPath=none is what makes the verdict mean anything. Plenty of people
# carry "ControlMaster auto" in a Host * block, and a request that rides an
# existing master never authenticates at all, so an unauthorized device gets
# reported as authorized for as long as ControlPersist keeps that socket warm.
# The tunnel opens a master of its own and does have to authenticate, so this
# probe has to as well.
tellico_probe_ssh() {
  # shellcheck disable=SC2046
  if tellico_probe_output=$(ssh -o BatchMode=yes -o ControlPath=none \
    $(tellico_identity_opts) \
    -o ConnectTimeout="$TELLICO_CONNECT_TIMEOUT" "$ssh_host" true 2>&1); then
    tellico_probe_result=ok
    return 0
  fi

  case $tellico_probe_output in
    *'Could not resolve hostname'*|*'Name or service not known'*|\
    *'nodename nor servname'*)
      tellico_probe_result=dns
      ;;
    *'Connection timed out'*|*'Operation timed out'*|*'No route to host'*|\
    *'Network is unreachable'*|*'Connection refused'*|*'Connection closed'*)
      tellico_probe_result=unreachable
      ;;
    *'Host key verification failed'*|*'HOST IDENTIFICATION HAS CHANGED'*)
      tellico_probe_result=hostkey
      ;;
    *'Permission denied'*)
      tellico_probe_result=denied
      ;;
    *)
      tellico_probe_result=unknown
      ;;
  esac
  return 1
}

tellico_explain_dns() {
  cat <<EOF

Next step: '$ssh_host' does not resolve.

  Add an alias to ~/.ssh/config, naming your own cluster account and the
  key this device should offer:

    Host $ssh_host
      HostName tellico.icl.utk.edu
      User YOUR_CLUSTER_ACCOUNT
      IdentityFile ~/.ssh/id_ed25519

  $TELLICO_SERVICE_USER owns the allocation but is not a shared login. Use
  it as User only if it is your account.

  If the alias is already there, the name is resolved by the site DNS, so
  connect to the VPN first.
EOF
}

tellico_explain_unreachable() {
  cat <<EOF

Next step: the host resolves but does not accept connections.

  This is almost always the VPN. Connect to it and try again.
  Raise TELLICO_CONNECT_TIMEOUT if the link is just slow.
EOF
}

tellico_explain_hostkey() {
  cat <<EOF

Next step: the host key does not match ~/.ssh/known_hosts.

  Verify the change is expected before removing the stored key:

    ssh-keygen -R $(tellico_ssh_target | sed 's/.*@//; s/:.*//')
EOF
}

# True when the private key is encrypted and no agent is holding it, which
# BatchMode reports as a plain "Permission denied". Takes either half of the
# pair.
tellico_key_locked() {
  tellico_privkey=${1%.pub}
  [ -r "$tellico_privkey" ] || return 1
  if ssh-keygen -y -P '' -f "$tellico_privkey" >/dev/null 2>&1; then
    return 1
  fi
  if [ -r "$tellico_privkey.pub" ]; then
    tellico_fingerprint=$(ssh-keygen -lf "$tellico_privkey.pub" 2>/dev/null |
      awk '{print $2}')
  else
    tellico_fingerprint=$(ssh-keygen -lf "$tellico_privkey" 2>/dev/null |
      awk '{print $2}')
  fi
  [ -n "$tellico_fingerprint" ] || return 0
  if ssh-add -l 2>/dev/null | grep -qF "$tellico_fingerprint"; then
    return 1
  fi
  return 0
}

# True when ssh comes from Windows via WSL interop rather than from the
# distribution, which makes ~/.ssh and agent handling behave unexpectedly.
tellico_ssh_is_windows() {
  case $(command -v ssh 2>/dev/null) in
    /mnt/*) return 0 ;;
    *) return 1 ;;
  esac
}

# Why "Permission denied" happened: nokey, nopub, locked, or unauthorized.
# The status line and the explanation both read this, so the two agree.
tellico_denied_reason() {
  # ssh refusing to load a key is reported by the server as the same
  # "Permission denied" an unauthorized key gets, so read ssh's own
  # complaint before blaming the far end. Checked first: a key that cannot
  # be loaded is never offered, whatever else is true of it.
  case ${tellico_probe_output:-} in
    *'bad permissions'*|*'are too open'*|*'This private key will be ignored'*|\
    *'invalid format'*)
      printf 'keyperms\n'
      return 0
      ;;
  esac

  tellico_reason_key=$(tellico_device_key)
  if [ -z "$tellico_reason_key" ]; then
    printf 'nokey\n'
  elif [ ! -r "$tellico_reason_key.pub" ]; then
    printf 'nopub\n'
  elif tellico_key_locked "$tellico_reason_key"; then
    printf 'locked\n'
  else
    printf 'unauthorized\n'
  fi
}

# Added when the account being used is the one that owns the allocation, which
# is one person's account and not a shared login. Authorizing a device there
# is the service owner's own case, so this is a note rather than a failure.
tellico_note_service_account() {
  [ "$(tellico_ssh_account)" = "$TELLICO_SERVICE_USER" ] || return 0
  cat <<EOF

  Note: you are connecting as $TELLICO_SERVICE_USER, the account that owns the
  allocation. That is not a shared login. Unless it is your account, set
  User to your own in the 'Host $ssh_host' block of ~/.ssh/config and
  authorize this device there instead.
EOF
}

tellico_explain_denied() {
  tellico_account=$(tellico_ssh_account)
  tellico_key=$(tellico_device_key)

  case $(tellico_denied_reason) in
    keyperms)
      cat <<EOF

Next step: ssh refused to load the key this device offers, so it offered no
key at all. The server reports that as the same "Permission denied" an
unauthorized key gets, so this is not about $tellico_account's
authorized_keys. ssh said:

EOF
      printf '%s\n' "${tellico_probe_output:-}" |
        grep -E 'Load key|too open|will be ignored|invalid format' |
        sed 's/^/    /'
      tellico_keyperms_pub=$(tellico_pub_identityfile)
      if [ -n "$tellico_keyperms_pub" ]; then
        cat <<EOF

  IdentityFile names $tellico_keyperms_pub, the public half. ssh reads an
  IdentityFile as a private key and requires private-key permissions, which
  a public key correctly does not have. Point it at the private key in the
  'Host $ssh_host' block of ~/.ssh/config:

    IdentityFile ${tellico_keyperms_pub%.pub}

  The public-key spelling only works when an agent is holding the private
  key, which is not the case here.
EOF
      else
        cat <<EOF

  A private key must not be readable by anyone else:

    chmod 600 ${tellico_key:-~/.ssh/id_ed25519}
EOF
      fi
      cat <<EOF

  Then rerun: ./doctor.sh
EOF
      ;;
    nokey)
      cat <<EOF

Next step: this device has no SSH key yet. Create one, then authorize it for
the $tellico_account account on Tellico.

    ssh-keygen -t ed25519 -f $(tellico_intended_key) -C "$(id -un)@$(uname -n)"
    ./doctor.sh

  That second run prints the new public key and the commands that authorize
  it. Never copy a private key from another device; each one gets its own.
EOF
      tellico_note_service_account
      ;;
    nopub)
      cat <<EOF

Next step: this device has a private key but not its public half, so there is
nothing to print or authorize yet. Recreate it from the private key:

    ssh-keygen -y -f $tellico_key >$tellico_key.pub
    ./doctor.sh

  ssh-keygen asks for the passphrase if the key has one.
EOF
      ;;
    locked)
      cat <<EOF

Next step: this device's key is encrypted and no SSH agent is holding it,
so the non-interactive check cannot use it. The key may well already be
authorized on Tellico.

    ssh-add $tellico_key

  On macOS, store the passphrase in the keychain so this persists:

    ssh-add --apple-use-keychain $tellico_key

  Then rerun: ./doctor.sh
EOF
      ;;
    *)
      cat <<EOF

Next step: this device's SSH key is not authorized for $tellico_account on
Tellico. It has to be in that account's ~/.ssh/authorized_keys.

  Public key ($tellico_key.pub):

EOF
      sed 's/^/    /' "$tellico_key.pub"
      cat <<EOF

  From this machine, if the account still accepts passwords:

    ssh-copy-id -o ControlPath=none -i $tellico_key.pub $ssh_host

  Or, from a machine that already works:

    ssh $ssh_host 'umask 077; mkdir -p ~/.ssh; echo "$(cat "$tellico_key.pub")" >> ~/.ssh/authorized_keys'

  Then rerun: ./install.sh
EOF
      tellico_note_service_account
      ;;
  esac
}

tellico_explain_unknown() {
  cat <<EOF

Next step: SSH failed for an unrecognized reason. Raw output:

$(printf '%s\n' "$tellico_probe_output" | sed 's/^/    /')
EOF
}

tellico_explain_key() {
  cat <<EOF

Next step: SSH works, but the account you connect as
($(tellico_ssh_account)) cannot read the model API key:

    $TELLICO_REMOTE_KEY_PATH

  That path is the lab's shared copy. If your account cannot read it, ask
  $TELLICO_SERVICE_USER to add you, or point the installer at a copy you can
  read:

    ./install.sh --remote-key-path /path/to/api-key
EOF
}

# Probes in dependency order and prints one actionable next step.
# Returns 0 when the client can reach the key, 1 otherwise.
tellico_preflight() {
  tellico_target=$(tellico_ssh_target)
  case $tellico_target in
    '')
      tellico_status_line 'ssh config' WARN "no target configured for '$ssh_host'"
      ;;
    *"@$ssh_host:"*)
      # ssh echoes the alias back as the hostname when no Host block matched,
      # so this is a bare name unless it is already an address or FQDN.
      case $ssh_host in
        *.*|*:*) tellico_status_line 'ssh config' OK "$tellico_target" ;;
        *) tellico_status_line 'ssh config' WARN "no Host block for '$ssh_host'" ;;
      esac
      ;;
    *)
      tellico_status_line 'ssh config' OK "$tellico_target"
      ;;
  esac

  if tellico_probe_ssh; then
    tellico_status_line network OK 'host reachable'
    tellico_status_line 'ssh auth' OK 'this device is authorized'
  else
    case $tellico_probe_result in
      dns)
        tellico_status_line network FAIL "cannot resolve '$ssh_host'"
        tellico_explain_dns
        ;;
      unreachable)
        tellico_status_line network FAIL 'host unreachable (VPN?)'
        tellico_explain_unreachable
        ;;
      hostkey)
        tellico_status_line network OK 'host reachable'
        tellico_status_line 'ssh auth' FAIL 'host key mismatch'
        tellico_explain_hostkey
        ;;
      denied)
        tellico_status_line network OK 'host reachable'
        case $(tellico_denied_reason) in
          keyperms)
            tellico_status_line 'ssh auth' FAIL 'ssh could not load this device'"'"'s key'
            ;;
          nokey)
            tellico_status_line 'ssh auth' FAIL 'this device has no SSH key'
            ;;
          nopub)
            tellico_status_line 'ssh auth' FAIL 'private key has no public half'
            ;;
          locked)
            tellico_status_line 'ssh auth' FAIL 'key is encrypted and not in an agent'
            ;;
          *)
            tellico_status_line 'ssh auth' FAIL \
              "key not authorized for $(tellico_ssh_account)"
            ;;
        esac
        tellico_explain_denied
        ;;
      *)
        tellico_status_line network '?' 'ssh failed'
        tellico_explain_unknown
        ;;
    esac
    return 1
  fi

  # shellcheck disable=SC2046
  if ssh -o BatchMode=yes -o ConnectTimeout="$TELLICO_CONNECT_TIMEOUT" \
    $(tellico_identity_opts) \
    "$ssh_host" "test -r '$TELLICO_REMOTE_KEY_PATH'" 2>/dev/null; then
    tellico_status_line 'api key' OK 'readable on the cluster'
  else
    tellico_status_line 'api key' FAIL 'not readable on the cluster'
    tellico_explain_key
    return 1
  fi

  return 0
}

# Reports whether the two model servers currently have an allocation.
# Returns 0 when they are up, 1 otherwise.
tellico_check_allocation() {
  # squeue and an authenticated /v1/models probe are both available to any
  # account on the cluster, unlike the service owner's qwen38-* helpers, which
  # live in a home directory no other user can traverse.
  # The rolling service has a job per node and queued successors; the state
  # sorts last alphabetically, so RUNNING wins over PENDING.
  tellico_alloc=$(ssh -o BatchMode=yes \
    -o ConnectTimeout="$TELLICO_CONNECT_TIMEOUT" "$ssh_host" "
      printf 'user %s\n' \"\$(id -un)\"
      printf 'state %s\n' \"\$(squeue -h -u '$TELLICO_SERVICE_USER' \
        -n '$TELLICO_JOB_NAME' -o '%T' 2>/dev/null | sort | tail -n 1)\"
      for tellico_node in $TELLICO_COMPUTE_NODES; do
        if curl -fsS --max-time 5 \
          -H \"Authorization: Bearer \$(cat '$TELLICO_REMOTE_KEY_PATH')\" \
          \"http://\$tellico_node:$TELLICO_MODEL_PORT/v1/models\" >/dev/null 2>&1
        then
          printf 'ready %s\n' \"\$tellico_node\"
        fi
      done
    " 2>/dev/null)

  tellico_alloc_user=$(printf '%s\n' "$tellico_alloc" | awk '$1 == "user" { print $2 }')
  tellico_alloc_state=$(printf '%s\n' "$tellico_alloc" | awk '$1 == "state" { print $2 }')
  tellico_alloc_ready=$(printf '%s\n' "$tellico_alloc" | grep -c '^ready ' || true)
  # Counted with tr rather than word-splitting an unquoted expansion, which
  # zsh does not do -- this file is sourced by interactive shells too.
  tellico_alloc_total=$(printf '%s' "$TELLICO_COMPUTE_NODES" |
    tr -s ' ' '\n' | grep -c .)

  if [ "$tellico_alloc_ready" -eq "$tellico_alloc_total" ]; then
    tellico_status_line allocation OK 'model servers running'
    return 0
  fi

  if [ "$tellico_alloc_ready" -gt 0 ]; then
    tellico_status_line allocation WARN \
      "only $tellico_alloc_ready of $tellico_alloc_total servers answering"
  else
    case $tellico_alloc_state in
      RUNNING) tellico_status_line allocation WARN 'job running, servers still loading' ;;
      PENDING) tellico_status_line allocation FAIL 'job queued, waiting for nodes' ;;
      '') tellico_status_line allocation FAIL 'no allocation for the service job' ;;
      *) tellico_status_line allocation FAIL "job state $tellico_alloc_state" ;;
    esac
  fi

  echo
  case $tellico_alloc_state in
    RUNNING|PENDING)
      echo 'Next step: the allocation exists but the servers are not ready yet.'
      echo 'A cold start loads the model onto both GPUs and takes a few minutes.'
      echo 'Recheck with ./doctor.sh, then: tellico-qwen-tunnel restart'
      ;;
    *)
      echo 'Next step: the model servers only exist while a Slurm allocation is'
      echo 'active, and there is none right now.'
      echo
      if [ "$tellico_alloc_user" = "$TELLICO_SERVICE_USER" ]; then
        echo "    ssh $ssh_host qwen38-submit"
        echo "    ssh $ssh_host 'qwen38-status --wait'"
        echo '    tellico-qwen-tunnel restart'
      else
        echo "Ask $TELLICO_SERVICE_USER to start it; only that account can submit"
        echo 'the job. Then: tellico-qwen-tunnel restart'
      fi
      ;;
  esac
  echo
  return 1
}

# Profile file the user's login shell reads for interactive sessions.
tellico_shell_profile() {
  case ${SHELL##*/} in
    zsh) printf '%s\n' "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      # macOS terminals start login shells, which skip .bashrc.
      if [ "$(uname -s)" = Darwin ]; then
        printf '%s\n' "$HOME/.bash_profile"
      else
        printf '%s\n' "$HOME/.bashrc"
      fi
      ;;
    fish) printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish" ;;
    ksh) printf '%s\n' "$HOME/.kshrc" ;;
    *) printf '%s\n' "$HOME/.profile" ;;
  esac
}

# The line that puts ~/.local/bin on PATH, in that shell's own syntax.
tellico_path_line() {
  case ${SHELL##*/} in
    fish) printf '%s\n' 'fish_add_path "$HOME/.local/bin"' ;;
    *) printf '%s\n' 'export PATH="$HOME/.local/bin:$PATH"' ;;
  esac
}

tellico_profile_sets_path() {
  [ -r "$1" ] || return 1
  # Only an uncommented line counts; many profiles ship this commented out.
  grep -q '^[^#]*\.local/bin' "$1"
}

# $1 is the commands' directory; unset, ~/.local/bin (see TELLICO_BIN_DIR).
tellico_bin_on_path() {
  tellico_path_dir=${1:-"$HOME/.local/bin"}
  case :"${PATH}": in
    *:"$tellico_path_dir":*) return 0 ;;
    *) return 1 ;;
  esac
}

# OpenCode's major version, or nothing when it cannot be read. 1.x prints a
# bare "1.18.30"; 2.x prints "opencode v2.5.0". This setup is OpenCode 2 only,
# and the launcher and remote installer use this to refuse OpenCode 1.
tellico_opencode_major() {
  opencode --version 2>/dev/null |
    sed -n 's/^[^0-9]*\([0-9][0-9]*\)\..*/\1/p' |
    head -n 1
}

# OpenCode's full version (2.5.0), or nothing when it cannot be read.
tellico_opencode_version() {
  opencode --version 2>/dev/null |
    sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' |
    head -n 1
}

# The oldest OpenCode this setup is verified against. Its plugins, launcher
# and config rely on behaviour measured on 2.5.0: subagents always running in
# the background, a per-launch agent variant applying only beside its model,
# and the quiet model taking every title and compaction request.
TELLICO_OPENCODE_MIN=2.5.0

# Whether the installed OpenCode is new enough: 0 when it is at least
# TELLICO_OPENCODE_MIN, 1 when it is an older 2.x or its version cannot be
# read (a warning: it may still work), 2 for OpenCode 1, which cannot run this
# setup at all. Prints the version found, or nothing, on stdout.
tellico_check_opencode_version() {
  tellico_oc_version=$(tellico_opencode_version)
  printf '%s\n' "$tellico_oc_version"
  [ -n "$tellico_oc_version" ] || return 1
  tellico_oc_major=${tellico_oc_version%%.*}
  tellico_oc_rest=${tellico_oc_version#*.}
  tellico_oc_minor=${tellico_oc_rest%%.*}
  tellico_min_major=${TELLICO_OPENCODE_MIN%%.*}
  tellico_min_rest=${TELLICO_OPENCODE_MIN#*.}
  tellico_min_minor=${tellico_min_rest%%.*}
  if [ "$tellico_oc_major" -lt 2 ]; then
    return 2
  fi
  if [ "$tellico_oc_major" -gt "$tellico_min_major" ]; then
    return 0
  fi
  [ "$tellico_oc_minor" -ge "$tellico_min_minor" ]
}

# OpenCode 2's CLI config overlay that adds one TUI plugin directory to the
# user's own "plugins" list (its relative entries made absolute), on stdout; nothing when that list cannot be read
# safely, so the caller can skip the plugin rather than drop the user's. The
# overlay replaces arrays wholesale, which is why the user's list is copied in.
tellico_cli_plugin_overlay() {
  tellico_cli_file="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/cli.json"
  if [ ! -e "$tellico_cli_file" ]; then
    printf '{"plugins":["%s"]}\n' "$1"
    return 0
  fi
  command -v python3 >/dev/null 2>&1 || return 0
  python3 - "$tellico_cli_file" "$1" <<'TELLICO_PY' 2>/dev/null || true
import json, os, re, sys
text = open(sys.argv[1], encoding="utf-8").read()
# cli.json is JSONC: drop // and /* */ comments outside strings, and trailing
# commas, before a strict parse. Anything stranger fails the parse, and then
# nothing is printed.
out, i, n, in_str = [], 0, len(text), False
while i < n:
    c = text[i]
    if in_str:
        out.append(c)
        if c == "\\" and i + 1 < n:
            out.append(text[i + 1]); i += 2; continue
        if c == '"': in_str = False
        i += 1; continue
    if c == '"': in_str = True; out.append(c); i += 1; continue
    if text.startswith("//", i):
        j = text.find("\n", i); i = n if j < 0 else j; continue
    if text.startswith("/*", i):
        j = text.find("*/", i + 2); i = n if j < 0 else j + 2; continue
    out.append(c); i += 1
config = json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)) or "{}")
plugins = config.get("plugins", []) if isinstance(config, dict) else None
if not isinstance(plugins, list):
    sys.exit(1)
# A relative path in cli.json means "next to this file", but the launcher
# points OpenCode at its own config directory, where cli.json is a symlink
# and the path would miss. So "./" and "../" entries are made absolute
# against the user's directory; npm specs and absolute paths are kept.
base = os.path.dirname(os.path.abspath(sys.argv[1]))
plugins = [os.path.normpath(os.path.join(base, p))
           if isinstance(p, str) and p.startswith(("./", "../")) else p
           for p in plugins]
if sys.argv[2] not in plugins:
    plugins = plugins + [sys.argv[2]]
print(json.dumps({"plugins": plugins}))
TELLICO_PY
}

# The MCP servers in the user's global OpenCode config (opencode.json, then
# opencode.jsonc, under ~/.config/opencode), as a ',"mcp":{...}' fragment for
# the launcher's runtime config; nothing when there are none or the files
# cannot be read. Isolation hides that directory from Tellico sessions, but the
# tellico-vscode extension writes an "All projects" MCP server there and tells
# the user it reaches every session, Tellico's included, so the launcher
# carries this one key across for the servers that extension starts.
tellico_user_mcp_config() {
  command -v python3 >/dev/null 2>&1 || return 0
  python3 - "${XDG_CONFIG_HOME:-$HOME/.config}/opencode" <<'TELLICO_PY' 2>/dev/null || true
import json, os, re, sys
def jsonc(text):
    # The same JSONC reading as tellico_cli_plugin_overlay: comments outside
    # strings and trailing commas go, anything stranger fails the parse.
    out, i, n, in_str = [], 0, len(text), False
    while i < n:
        c = text[i]
        if in_str:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(text[i + 1]); i += 2; continue
            if c == '"': in_str = False
            i += 1; continue
        if c == '"': in_str = True; out.append(c); i += 1; continue
        if text.startswith("//", i):
            j = text.find("\n", i); i = n if j < 0 else j; continue
        if text.startswith("/*", i):
            j = text.find("*/", i + 2); i = n if j < 0 else j + 2; continue
        out.append(c); i += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)) or "{}")
servers = {}
for name in ("opencode.json", "opencode.jsonc"):
    path = os.path.join(sys.argv[1], name)
    if not os.path.isfile(path):
        continue
    try:
        config = jsonc(open(path, encoding="utf-8").read())
    except (OSError, ValueError):
        continue
    mcp = config.get("mcp") if isinstance(config, dict) else None
    if isinstance(mcp, dict):
        servers.update({k: v for k, v in mcp.items() if isinstance(v, dict)})
if servers:
    print(',"mcp":' + json.dumps(servers, separators=(",", ":")))
TELLICO_PY
}

# OpenCode 2 runs plain invocations through a shared background service that
# was started without this client's OPENCODE_CONFIG, so the variable is
# ignored and the node providers come back as "Model unavailable".
# --standalone gives the session its own server, which does read the config.
# Every supported OpenCode has the flag (2.5.0 does); the probe only keeps a
# future release that drops it from failing on an unknown option.
# TELLICO_OPENCODE_STANDALONE=0 or 1 overrides the probe.
tellico_opencode_standalone_flag() {
  case ${TELLICO_OPENCODE_STANDALONE:-auto} in
    1|true|yes|on)
      echo '--standalone'
      return 0
      ;;
    0|false|no|off)
      return 0
      ;;
  esac

  if opencode --help 2>&1 | grep -q -- '--standalone'; then
    echo '--standalone'
  fi
}

# True when the installed provider configuration declares the providers and
# model that opencode-tellico will ask for.
#
# OpenCode offers no version-stable way to validate a config file:
# "opencode models" takes no provider argument, reports the background
# service's providers rather than OPENCODE_CONFIG's, and lists nothing at all
# under --standalone. So inspect the file directly, using a JSON parser only
# when the system happens to have one.
tellico_check_config() {
  tellico_config=$1
  tellico_config_ok=true

  if [ ! -s "$tellico_config" ]; then
    echo "missing or empty: $tellico_config" >&2
    return 1
  fi

  for tellico_node in 0 1; do
    if ! grep -q "\"tellico-$tellico_node\"" "$tellico_config"; then
      echo "provider tellico-$tellico_node is missing from $tellico_config" >&2
      tellico_config_ok=false
    fi
  done

  if ! grep -q '"qwen3\.8-27b-gsq-iq3s"' "$tellico_config"; then
    echo "model qwen3.8-27b-gsq-iq3s is missing from $tellico_config" >&2
    tellico_config_ok=false
  fi

  if command -v python3 >/dev/null 2>&1; then
    if ! python3 -c 'import json,sys; json.load(open(sys.argv[1]))' \
      "$tellico_config" >/dev/null 2>&1; then
      echo "not valid JSON: $tellico_config" >&2
      tellico_config_ok=false
    fi
  fi

  # A plugin the config names but the install did not copy across is silently
  # skipped by OpenCode, which would leave the credential guard off without
  # saying so. Half an install is worth reporting as a broken one. Each plugin
  # is a directory, which OpenCode 2 requires; it needs both files to load.
  while IFS= read -r tellico_config_plugin; do
    [ -n "$tellico_config_plugin" ] || continue
    if [ ! -r "$tellico_config_plugin/index.js" ] ||
      [ ! -r "$tellico_config_plugin/package.json" ]; then
      echo "plugin named by $tellico_config but not installed:" \
        "$tellico_config_plugin" >&2
      tellico_config_ok=false
    fi
  done <<EOF
$(sed -n 's|.*"\(/[^"]*/plugins/[^"]*\)".*|\1|p' "$tellico_config")
EOF

  # The prompt files the agents name and the role tails plugins/tellico-roles
  # reads, beside the config. A missing role tail is skipped without a word,
  # leaving that agent on the shared core alone, so it is reported here.
  tellico_config_home=$(dirname "$tellico_config")
  for tellico_config_prompt in core.md core-extended.md roles/build.md \
    roles/orchestrate.md roles/worker.md; do
    if [ ! -r "$tellico_config_home/prompts/$tellico_config_prompt" ]; then
      echo "prompt not installed: $tellico_config_home/prompts/$tellico_config_prompt" >&2
      tellico_config_ok=false
    fi
  done

  [ "$tellico_config_ok" = true ]
}

# The Hermes managed-scope overlay for one lead node. Hermes merges this file
# over the user's own config.yaml, and the merge is fail-open: an overlay it
# cannot parse is logged and ignored, after which the session quietly runs on
# whatever provider the user's own file names. That is the one failure here
# that looks like success, so it is worth its own check.
tellico_check_hermes() {
  tellico_hermes_config=$1
  tellico_hermes_node=$2
  tellico_hermes_ok=true

  if [ ! -s "$tellico_hermes_config" ]; then
    echo "missing or empty: $tellico_hermes_config" >&2
    return 1
  fi

  for tellico_hermes_provider in 0 1; do
    if ! grep -q "^  tellico-$tellico_hermes_provider:" \
      "$tellico_hermes_config"; then
      echo "provider tellico-$tellico_hermes_provider is missing from" \
        "$tellico_hermes_config" >&2
      tellico_hermes_ok=false
    fi
  done

  # The overlay exists to pin this node; an overlay for node 0 that names node
  # 1 would start every session on the wrong server without any error.
  if ! grep -q "^  provider: tellico-$tellico_hermes_node\$" \
    "$tellico_hermes_config"; then
    echo "$tellico_hermes_config does not pin model.provider to" \
      "tellico-$tellico_hermes_node" >&2
    tellico_hermes_ok=false
  fi

  if ! grep -q 'qwen3\.8-27b-gsq-iq3s' "$tellico_hermes_config"; then
    echo "model qwen3.8-27b-gsq-iq3s is missing from" \
      "$tellico_hermes_config" >&2
    tellico_hermes_ok=false
  fi

  # Every child lands on the peer node, which has two slots, and Hermes
  # defaults the cap to 10. Losing this line turns finished subagent work into
  # gateway queue timeouts.
  if ! grep -q '^  max_concurrent_children: 2$' "$tellico_hermes_config"; then
    echo "$tellico_hermes_config does not cap subagents at the two slots a" \
      "node has" >&2
    tellico_hermes_ok=false
  fi

  # Summaries must not think -- the rule the no-thinking quiet model enforces
  # under OpenCode. Hermes only honours it when the compression route names a
  # provider and a model as well as the effort, so losing any of the three
  # silently puts reasoning back into every compaction.
  if ! grep -q '^    reasoning_effort: none$' "$tellico_hermes_config"; then
    echo "$tellico_hermes_config does not turn reasoning off for the" \
      "auxiliary summary tasks" >&2
    tellico_hermes_ok=false
  fi

  # An unrendered placeholder parses as YAML, so nothing downstream would
  # complain -- the request would just go to a host called
  # __TELLICO_BASE_URL_0__.
  if grep -q '__TELLICO_' "$tellico_hermes_config"; then
    echo "unfilled placeholders remain in $tellico_hermes_config" >&2
    tellico_hermes_ok=false
  fi

  # Hermes parses this with a YAML library this setup cannot assume is
  # installed anywhere else, so the check is what is available: python3 with
  # PyYAML when both are present, and otherwise nothing. Tabs are worth
  # catching on their own, being the one indentation mistake YAML rejects
  # outright and sed-based rendering can introduce.
  if printf '%s' "$(cat "$tellico_hermes_config")" | grep -q "$(printf '\t')"; then
    echo "$tellico_hermes_config contains a tab, which YAML rejects" >&2
    tellico_hermes_ok=false
  fi
  if command -v python3 >/dev/null 2>&1; then
    if python3 -c 'import yaml' >/dev/null 2>&1; then
      if ! python3 -c 'import yaml,sys; yaml.safe_load(open(sys.argv[1]))' \
        "$tellico_hermes_config" >/dev/null 2>&1; then
        echo "not valid YAML: $tellico_hermes_config" >&2
        tellico_hermes_ok=false
      fi
    fi
  fi

  [ "$tellico_hermes_ok" = true ]
}

# --- Rendering and drift ----------------------------------------------------
#
# config/opencode.json is a template: install.sh fills in the endpoints and
# the plugin directory of this particular device. Everything in these two
# functions exists so that only one place knows which placeholders there are.

# One provider's base URL. Tunnel mode forwards the private cluster endpoints
# to loopback; gateway mode points at the gateway's node-pinned path.
tellico_base_url() {
  tellico_url_mode=$1
  tellico_url_gateway=$2
  tellico_url_node=$3
  tellico_url_port=$4

  if [ "$tellico_url_mode" = gateway ]; then
    printf '%s/node%s\n' "${tellico_url_gateway%/}" "$tellico_url_node"
  else
    printf 'http://127.0.0.1:%s/v1\n' "$tellico_url_port"
  fi
}

# The API key file for a connection. The two modes use different keys -- the
# cluster's model key over the tunnel, a per-user key at the gateway -- so a
# device that uses both keeps both. The installed mode keeps "api-key", which
# leaves every existing install unchanged; the other mode gets
# "api-key.<mode>", so starting a tunnel never overwrites a gateway key or the
# reverse. All three secret guards already match "api-key" plus any suffix.
tellico_key_file() {
  tellico_key_dir=$1
  tellico_key_installed=$2
  tellico_key_connection=$3

  if [ "$tellico_key_connection" = "$tellico_key_installed" ]; then
    printf '%s/api-key\n' "$tellico_key_dir"
  else
    printf '%s/api-key.%s\n' "$tellico_key_dir" "$tellico_key_connection"
  fi
}

# The template with every placeholder filled in, on stdout.
tellico_render_config() {
  sed \
    -e "s|__TELLICO_BASE_URL_0__|$2|g" \
    -e "s|__TELLICO_BASE_URL_1__|$3|g" \
    -e "s|__TELLICO_PLUGIN_DIR__|$4|g" \
    -e "s|__TELLICO_CONFIG_DIR__|${5-}|g" \
    "$1"
}

# The Hermes overlay for one lead node, on stdout. Hermes chooses its node
# through config rather than a flag -- model.provider for the session and
# delegation.provider for the subagents -- so the template is rendered once
# per node and bin/hermes-tellico picks the directory. The extra placeholders
# are the lead node's number, its peer's, and the lead's own base URL.
tellico_render_hermes_config() {
  tellico_hermes_template=$1
  tellico_hermes_url0=$2
  tellico_hermes_url1=$3
  tellico_hermes_dir=$4
  tellico_hermes_lead=$5

  if [ "$tellico_hermes_lead" = 0 ]; then
    tellico_hermes_peer=1
    tellico_hermes_lead_url=$tellico_hermes_url0
  else
    tellico_hermes_peer=0
    tellico_hermes_lead_url=$tellico_hermes_url1
  fi

  tellico_render_config "$tellico_hermes_template" \
    "$tellico_hermes_url0" "$tellico_hermes_url1" '' "$tellico_hermes_dir" |
    sed \
      -e "s|__TELLICO_BASE_URL_LEAD__|$tellico_hermes_lead_url|g" \
      -e "s|__TELLICO_LEAD__|$tellico_hermes_lead|g" \
      -e "s|__TELLICO_PEER__|$tellico_hermes_peer|g"
}

# Which server hosts the session. Left to itself every device would pick node
# 0, piling every user's always-on session onto one server and costing it the
# prompt-cache affinity that makes a long session cheap. Derive it from the
# device instead: stable, so this device always starts on the same node and
# keeps its cache, but spread across users. Shared by every launcher here so
# one device does not disagree with itself between harnesses.
tellico_default_lead_node() {
  if [ -n "${TELLICO_LEAD_NODE:-}" ]; then
    case $TELLICO_LEAD_NODE in
      0|1)
        printf '%s\n' "$TELLICO_LEAD_NODE"
        return 0
        ;;
      *)
        echo "$(basename "$0"): TELLICO_LEAD_NODE must be 0 or 1," \
          "got '$TELLICO_LEAD_NODE'" >&2
        return 2
        ;;
    esac
  fi
  tellico_node_seed=$(printf '%s' "${USER:-unknown}@$(uname -n)" | cksum | cut -d' ' -f1)
  printf '%s\n' "$((tellico_node_seed % 2))"
}

# The template parts of a config, with this device's substitutions put back.
# Comparing fingerprints asks "is the installed config still the repository's
# config", independently of which mode or ports the device was installed for.
# Whether those endpoints are the right ones is tellico_check_config's job and
# the gateway probe's, not this one's.
tellico_config_fingerprint() {
  sed \
    -e 's|"baseURL": "[^"]*"|"baseURL": "__TELLICO_BASE_URL__"|' \
    -e 's|"baseUrl": "[^"]*"|"baseUrl": "__TELLICO_BASE_URL__"|' \
    -e 's|"[^"]*/plugins/|"__TELLICO_PLUGIN_DIR__/|' \
    -e 's|"!cat [^"]*/api-key"|"!cat __TELLICO_CONFIG_DIR__/api-key"|' \
    -e 's|--base-url "[^"]*"|--base-url "__TELLICO_BASE_URL__"|' \
    -e 's|^tellico_config_dir=.*|tellico_config_dir="__TELLICO_CONFIG_DIR__"|' \
    "$1"
}

# The same idea for the Hermes overlay, which needs its own because it is YAML
# and because it is rendered once per node: the node a line names is
# normalised away too, so both installed copies compare against the one
# template. Which node each copy actually pins is tellico_check_hermes' job.
tellico_hermes_fingerprint() {
  sed \
    -e 's|^\( *\)api: .*|\1api: __TELLICO_BASE_URL__|' \
    -e 's|^\( *\)base_url: .*|\1base_url: __TELLICO_BASE_URL__|' \
    -e 's|^\( *\)key_cmd: cat .*|\1key_cmd: cat __TELLICO_CONFIG_DIR__/api-key|' \
    -e 's|^\( *\)provider: tellico-.*|\1provider: tellico-__TELLICO_NODE__|' \
    "$1"
}

# Files installed byte for byte, at the same relative path on both sides.
TELLICO_INSTALLED_COPIES='lib/checks.sh
prompts/core.md
prompts/core-extended.md
prompts/roles/build.md
prompts/roles/orchestrate.md
prompts/roles/worker.md
plugins/secret-guard/index.js
plugins/secret-guard/package.json
plugins/dispatch-balance/index.js
plugins/dispatch-balance/package.json
plugins/disk-guard/index.js
plugins/disk-guard/package.json
plugins/tellico-roles/index.js
plugins/tellico-roles/package.json
plugins/tellico-git-guard/index.js
plugins/tellico-git-guard/judge.js
plugins/tellico-git-guard/package.json
plugins/tellico-orientation/index.js
plugins/tellico-orientation/detect.js
plugins/tellico-orientation/package.json
plugins/tellico-edit-check/index.js
plugins/tellico-edit-check/check.js
plugins/tellico-edit-check/package.json
plugins/tellico-markup-scrub/index.js
plugins/tellico-markup-scrub/package.json
plugins/remote-control/index.js
plugins/remote-control/protocol.js
plugins/remote-control/package.json
plugins/loop-guard/index.js
plugins/loop-guard/detector.js
plugins/loop-guard/stall.js
plugins/loop-guard/package.json
pi/settings.json
pi/APPEND_SYSTEM.md
pi/extensions/secret-guard/index.js
pi/extensions/secret-guard/package.json
pi/extensions/tellico-guards/index.js
pi/extensions/tellico-guards/package.json
crush/hooks/secret-guard.sh
crush/hooks/fetch-guard.sh
plugins/tui-v2/subagents/tui.js
plugins/tui-v2/subagents/package.json'

# Commands installed into the PATH directory rather than the config directory.
TELLICO_INSTALLED_COMMANDS='opencode-tellico
pi-tellico
crush-tellico
hermes-tellico
tellico-qwen-tunnel
tellico-look'

# Which installed copies no longer match this checkout. Editing the repository
# changes nothing until install.sh copies the files across, and OpenCode then
# has to be restarted, so a stale copy looks exactly like a change that did
# not work -- the session runs happily on the old prompt. Names the drifted
# files in $tellico_drifted and the absent ones in $tellico_drift_absent;
# returns non-zero when there is anything to report.
tellico_check_drift() {
  tellico_drift_repo=$1
  tellico_drift_config=$2
  tellico_drift_bin=$3
  tellico_drifted=
  tellico_drift_absent=

  while IFS= read -r tellico_drift_name; do
    [ -n "$tellico_drift_name" ] || continue
    tellico_drift_live="$tellico_drift_config/$tellico_drift_name"
    if [ ! -r "$tellico_drift_live" ]; then
      tellico_drift_absent="$tellico_drift_absent $tellico_drift_name"
    elif ! cmp -s "$tellico_drift_repo/$tellico_drift_name" "$tellico_drift_live"; then
      tellico_drifted="$tellico_drifted $tellico_drift_name"
    fi
  done <<EOF
$TELLICO_INSTALLED_COPIES
EOF

  while IFS= read -r tellico_drift_name; do
    [ -n "$tellico_drift_name" ] || continue
    tellico_drift_live="$tellico_drift_bin/$tellico_drift_name"
    if [ ! -r "$tellico_drift_live" ]; then
      tellico_drift_absent="$tellico_drift_absent $tellico_drift_name"
    elif ! cmp -s "$tellico_drift_repo/bin/$tellico_drift_name" "$tellico_drift_live"; then
      tellico_drifted="$tellico_drifted $tellico_drift_name"
    fi
  done <<EOF
$TELLICO_INSTALLED_COMMANDS
EOF

  if [ ! -r "$tellico_drift_config/opencode.json" ]; then
    tellico_drift_absent="$tellico_drift_absent opencode.json"
  else
    tellico_drift_tmp="${TMPDIR:-/tmp}/tellico-drift.$$"
    tellico_config_fingerprint "$tellico_drift_config/opencode.json" \
      >"$tellico_drift_tmp"
    if ! tellico_config_fingerprint "$tellico_drift_repo/config/opencode.json" |
      cmp -s - "$tellico_drift_tmp"; then
      tellico_drifted="$tellico_drifted opencode.json"
    fi
    rm -f "$tellico_drift_tmp"
  fi

  if [ ! -r "$tellico_drift_config/pi/models.json" ]; then
    tellico_drift_absent="$tellico_drift_absent pi/models.json"
  else
    tellico_drift_tmp="${TMPDIR:-/tmp}/tellico-drift.$$"
    tellico_config_fingerprint "$tellico_drift_config/pi/models.json" \
      >"$tellico_drift_tmp"
    if ! tellico_config_fingerprint "$tellico_drift_repo/pi/models.json" |
      cmp -s - "$tellico_drift_tmp"; then
      tellico_drifted="$tellico_drifted pi/models.json"
    fi
    rm -f "$tellico_drift_tmp"
  fi

  # This setup's skills, installed into the isolated OpenCode config
  # directory rather than at the checkout's path, so they are not in
  # TELLICO_INSTALLED_COPIES; copied verbatim, so a plain compare.
  for tellico_drift_skill in "$tellico_drift_repo"/skills/*/SKILL.md; do
    [ -f "$tellico_drift_skill" ] || continue
    tellico_drift_name=${tellico_drift_skill%/SKILL.md}
    tellico_drift_name=skills/${tellico_drift_name##*/}
    for tellico_drift_where in opencode-home pi; do
      tellico_drift_live="$tellico_drift_config/$tellico_drift_where/$tellico_drift_name/SKILL.md"
      if [ ! -r "$tellico_drift_live" ]; then
        tellico_drift_absent="$tellico_drift_absent $tellico_drift_where/$tellico_drift_name"
      elif ! cmp -s "$tellico_drift_skill" "$tellico_drift_live"; then
        tellico_drifted="$tellico_drifted $tellico_drift_where/$tellico_drift_name"
      fi
    done
  done
  # And the other way round: a tellico-* skill this checkout no longer ships
  # is still offered to every isolated session until install.sh prunes it.
  for tellico_drift_skill in "$tellico_drift_config"/opencode-home/skills/tellico-* \
    "$tellico_drift_config"/pi/skills/tellico-*; do
    [ -d "$tellico_drift_skill" ] || continue
    tellico_drift_name=skills/${tellico_drift_skill##*/}
    if [ ! -f "$tellico_drift_repo/$tellico_drift_name/SKILL.md" ]; then
      tellico_drifted="$tellico_drifted $tellico_drift_name (no longer shipped)"
    fi
  done

  # Installed under a different path from the checkout's config/, so it is
  # not in TELLICO_INSTALLED_COPIES; copied verbatim, so a plain compare.
  if [ ! -r "$tellico_drift_config/magic-context.jsonc" ]; then
    tellico_drift_absent="$tellico_drift_absent magic-context.jsonc"
  elif ! cmp -s "$tellico_drift_repo/config/magic-context.jsonc" \
    "$tellico_drift_config/magic-context.jsonc"; then
    tellico_drifted="$tellico_drifted magic-context.jsonc"
  fi

  # One overlay per lead node, both rendered from hermes/config.yaml.
  for tellico_drift_node in 0 1; do
    tellico_drift_name="hermes/node$tellico_drift_node/config.yaml"
    if [ ! -r "$tellico_drift_config/$tellico_drift_name" ]; then
      tellico_drift_absent="$tellico_drift_absent $tellico_drift_name"
      continue
    fi
    tellico_drift_tmp="${TMPDIR:-/tmp}/tellico-drift.$$"
    tellico_hermes_fingerprint "$tellico_drift_config/$tellico_drift_name" \
      >"$tellico_drift_tmp"
    if ! tellico_hermes_fingerprint "$tellico_drift_repo/hermes/config.yaml" |
      cmp -s - "$tellico_drift_tmp"; then
      tellico_drifted="$tellico_drifted $tellico_drift_name"
    fi
    rm -f "$tellico_drift_tmp"
  done

  if [ ! -r "$tellico_drift_config/crush/tellico.crushrc" ]; then
    tellico_drift_absent="$tellico_drift_absent crush/tellico.crushrc"
  else
    tellico_drift_tmp="${TMPDIR:-/tmp}/tellico-drift.$$"
    tellico_config_fingerprint "$tellico_drift_config/crush/tellico.crushrc" \
      >"$tellico_drift_tmp"
    if ! tellico_config_fingerprint \
      "$tellico_drift_repo/crush/tellico.crushrc" |
      cmp -s - "$tellico_drift_tmp"; then
      tellico_drifted="$tellico_drifted crush/tellico.crushrc"
    fi
    rm -f "$tellico_drift_tmp"
  fi

  [ -z "$tellico_drifted" ] && [ -z "$tellico_drift_absent" ]
}

# --- Gateway mode -----------------------------------------------------------
#
# A device reaches the models one of two ways, recorded as TELLICO_MODE in
# client.env: "tunnel" forwards the private cluster endpoints over SSH, and
# "gateway" talks to the API gateway with a per-user key and needs no cluster
# account at all. Everything above this line is for tunnel mode.

tellico_is_gateway() {
  [ "${TELLICO_MODE:-tunnel}" = gateway ]
}

# Base URL with any trailing slash removed, so joining a path is predictable.
tellico_gateway_url() {
  tellico_url=${TELLICO_GATEWAY_URL:-}
  printf '%s\n' "${tellico_url%/}"
}

# One authenticated probe of the gateway. Sets tellico_gateway_result to ok,
# unconfigured, nokey, unreachable, unauthorized, no_allocation, or unknown.
tellico_gateway_probe() {
  tellico_gateway_key_file=$1
  tellico_gateway_base=$(tellico_gateway_url)

  if [ -z "$tellico_gateway_base" ]; then
    tellico_gateway_result=unconfigured
    return 1
  fi
  if [ ! -s "$tellico_gateway_key_file" ]; then
    tellico_gateway_result=nokey
    return 1
  fi

  tellico_gateway_code=$(curl -s -o /dev/null -w '%{http_code}' \
    --max-time "$TELLICO_CONNECT_TIMEOUT" \
    -H "Authorization: Bearer $(cat "$tellico_gateway_key_file")" \
    "$tellico_gateway_base/models" 2>/dev/null) || tellico_gateway_code=000

  case $tellico_gateway_code in
    200)
      tellico_gateway_result=ok
      return 0
      ;;
    000) tellico_gateway_result=unreachable ;;
    401|403) tellico_gateway_result=unauthorized ;;
    502|503) tellico_gateway_result=no_allocation ;;
    *) tellico_gateway_result=unknown ;;
  esac
  return 1
}

# Prints the one next step for whatever tellico_gateway_probe found.
tellico_explain_gateway() {
  tellico_gateway_key_file=$1
  tellico_gateway_base=$(tellico_gateway_url)

  case ${tellico_gateway_result:-unknown} in
    unconfigured)
      cat <<EOF

Next step: this device has no gateway URL recorded. Install gateway mode with
the URL and key the service operator gave you:

    ./install.sh --gateway-url https://HOST/v1

EOF
      ;;
    nokey)
      cat <<EOF

Next step: there is no API key at $tellico_gateway_key_file.
Ask the operator for one, then:

    ./install.sh --gateway-url $tellico_gateway_base

EOF
      ;;
    unreachable)
      cat <<EOF

Next step: nothing answered at $tellico_gateway_base.
The gateway is a host the operator runs, so this is usually on their side.
Check it yourself, since /health needs no key:

    curl ${tellico_gateway_base%/v1}/health

If that fails too, tell the operator the gateway is down. If it succeeds, the
recorded URL is wrong; reinstall with the correct one.

EOF
      ;;
    unauthorized)
      cat <<EOF

Next step: $tellico_gateway_base rejected this device's API key.
Keys can be revoked individually, so ask the operator for a new one and
reinstall:

    ./install.sh --gateway-url $tellico_gateway_base

EOF
      ;;
    no_allocation)
      cat <<EOF

Next step: the gateway is up but has no model server behind it. The cluster's
Slurm allocation has ended; only the service owner can submit another. Tell
them, then retry. Nothing on this device needs changing.

EOF
      ;;
    *)
      cat <<EOF

Next step: $tellico_gateway_base answered
HTTP ${tellico_gateway_code:-?}, which this check does not recognise. Send that
to the operator along with:

    curl -i -H "Authorization: Bearer \$(cat $tellico_gateway_key_file)" \\
      $tellico_gateway_base/models

EOF
      ;;
  esac
}

# Status line plus explanation. Returns non-zero when the gateway is not usable.
tellico_check_gateway() {
  tellico_gateway_key_file=$1
  tellico_gateway_base=$(tellico_gateway_url)

  if tellico_gateway_probe "$tellico_gateway_key_file"; then
    tellico_status_line gateway OK "$tellico_gateway_base"
    return 0
  fi

  case $tellico_gateway_result in
    unconfigured) tellico_status_line gateway FAIL 'no gateway URL recorded' ;;
    nokey) tellico_status_line gateway FAIL 'no API key on this device' ;;
    unreachable) tellico_status_line gateway FAIL "no answer from $tellico_gateway_base" ;;
    unauthorized) tellico_status_line gateway FAIL 'API key rejected' ;;
    no_allocation) tellico_status_line gateway WARN 'gateway up, no model server behind it' ;;
    *) tellico_status_line gateway FAIL "HTTP ${tellico_gateway_code:-?}" ;;
  esac
  tellico_explain_gateway "$tellico_gateway_key_file"
  return 1
}

# t3code keeps its provider instances in $T3CODE_HOME/userdata/settings.json
# and reloads the file when it changes. "add" writes a "tellico" OpenCode
# instance whose binary is opencode-tellico ($3) with TELLICO_T3CODE=1, so a
# t3code thread on it gets this setup's providers, plugins and build-tellico as
# its build agent; t3code's own OpenCode instance is left as it was. A
# displayName, accent colour, enabled state or extra variable the user gave
# the instance is kept. "remove" deletes the instance only while it still runs
# $3, together with the model-picker preferences t3code keeps under its name.
# The optional $4 names another instance to remove instead: older installs
# also added "tellico-frontier", retired on 2026-12-15. Returns 2 without
# python3, 1 when the file is not a JSON object or holds an instance of that
# name with another driver, 0 otherwise.
tellico_t3code_instance() {
  command -v python3 >/dev/null 2>&1 || return 2
  python3 - "$1" "$2" "$3" "${4:-tellico}" <<'TELLICO_PY'
import json, os, sys
action, path, binary, name = sys.argv[1:5]
try:
    with open(path, encoding="utf-8") as handle:
        settings = json.load(handle)
except FileNotFoundError:
    if action == "remove":
        sys.exit(0)
    settings = {}
except ValueError:
    sys.exit(1)
if not isinstance(settings, dict) or not isinstance(settings.get("providerInstances", {}), dict):
    sys.exit(1)
instances = settings.setdefault("providerInstances", {})
current = instances.get(name)
if current is not None and (not isinstance(current, dict) or current.get("driver") != "opencode"):
    sys.exit(1)
if action == "remove":
    if current is None or (current.get("config") or {}).get("binaryPath") != binary:
        sys.exit(0)
    del instances[name]
    # The retired tellico-frontier instance takes its picker preferences with
    # it. The "tellico" instance keeps them: they are the user's hand-tuned
    # hiddenModels and modelOrder, and --t3code brings the instance back.
    preferences = settings.get("providerModelPreferences")
    if name != "tellico" and isinstance(preferences, dict):
        preferences.pop(name, None)
else:
    instance = dict(current or {})
    instance["driver"] = "opencode"
    instance.setdefault("displayName", "Tellico")
    instance.setdefault("enabled", True)
    environment = [variable for variable in instance.get("environment", [])
                   if isinstance(variable, dict) and variable.get("name") != "TELLICO_T3CODE"]
    environment.append({"name": "TELLICO_T3CODE", "value": "1", "sensitive": False})
    instance["environment"] = environment
    instance["config"] = dict(instance.get("config") or {}, binaryPath=binary)
    instances[name] = instance
os.makedirs(os.path.dirname(path), exist_ok=True)
# Rewritten in place rather than renamed over, so t3code's watch on the path
# keeps the same file.
with open(path, "w", encoding="utf-8") as handle:
    json.dump(settings, handle, indent=2)
    handle.write("\n")
TELLICO_PY
}
