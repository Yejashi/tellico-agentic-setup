# Connection modes and the tunnel

Read before changing `bin/tellico-qwen-tunnel`, `bridge/`, `--connection`,
`config/gateway-url` or anything that branches on `TELLICO_MODE`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

- The client installs in one of two modes, recorded as `TELLICO_MODE` in
  `client.env`. `tunnel` forwards the cluster endpoints over SSH; `gateway`
  points the same two providers at the gateway's `/v1/node0` and `/v1/node1`
  paths and needs no cluster account. The session is identical either way, so
  a change to agents, prompts or context must hold for both. `install.sh`,
  `doctor.sh` and `tellico-qwen-tunnel` all branch on it, and in gateway mode
  `tellico-qwen-tunnel start` only probes the gateway -- which is why
  `opencode-tellico` needs no mode logic of its own for the installed mode.
- `opencode-tellico --connection tunnel|gateway` (`TELLICO_CONNECTION`)
  runs one launch over either mode without a reinstall; the VS Code
  extension's SSH/gateway switch is exactly this. It leaves the installed
  config alone and adds per-launch `provider` entries for all four providers
  with only `baseURL` and `apiKey`; OpenCode merges them over the installed
  ones, keeping models, variants and the worker header (verified on 2.0.26).
  `tellico-qwen-tunnel` reads the same variable after `client.env`, so it
  tunnels or only probes to match. The modes use different keys, so
  `tellico_key_file` gives the installed mode `api-key` and the other
  `api-key.<mode>`: a tunnel never overwrites a gateway key or the reverse,
  and every existing install is unchanged. The three secret guards already
  match `api-key` with any suffix. `install.sh` records the built-in gateway
  URL in tunnel mode too, so a tunnel install can switch to the gateway; the
  gateway key itself is written by the extension (mode 600, atomically) or
  by hand. Pi and Crush still use only the installed mode.
- `config/gateway-url` is the single source of the built-in gateway URL, read
  by both `install.sh` and `doctor.sh` so a user supplies only a key. It is a
  plain file rather than a value in `lib/checks.sh` because both scripts need
  it while parsing arguments, before they source that library. Never duplicate
  the URL into a script.
- `bin/tellico-qwen-tunnel` owns the SSH control socket and port forwards.
  Everything else goes through it; do not open ad-hoc tunnels. The one
  exception is `bridge/tellico-bridge`: since 2026-12-10 the cluster sits behind
  a password-only jump host that the off-campus gateway VM cannot reach, so a
  machine on the UTK network (the Mac mini, or since 2026-12-14 the Linux lab
  PC) carries `127.0.0.1:18080` to the VM by reverse forward and the VM's own
  tunnel is disabled. See `bridge/README.md`.
