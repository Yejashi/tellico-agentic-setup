# The OpenCode launcher (`bin/opencode-tellico`)

Read before changing `bin/opencode-tellico`, the agents' permissions in
`config/opencode.json` or anything about `opencode-home`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

- `bin/opencode-tellico` derives the default lead node from `$USER@$(uname -n)`
  so concurrent users spread across both servers instead of all leading on
  node 0. It must stay *stable* per device: the point is prompt-cache affinity,
  which a random choice each session would destroy. An explicit `0`/`1` and
  `TELLICO_LEAD_NODE` still win.
- `bin/opencode-tellico` selects the lead node and injects runtime config via
  `OPENCODE_CONFIG_CONTENT`. OpenCode's interactive command rejects `--model`,
  so the model and lead agent must travel through that env var.
- **Isolation.** A Tellico session must not read the user's personal OpenCode
  or Claude Code setup. OpenCode 2 loads `~/.config/opencode` (its
  `opencode.json`, agents, commands, skills, plugins, MCP servers and
  `AGENTS.md`) and `~/.claude/skills` into every session; on this device on
  2026-12-15 that was +3,729 tokens on every request (15 Claude Code skills,
  4 OpenCode skills, an MCP server's instructions) plus an MCP process per
  session. So every launch path of `bin/opencode-tellico` -- TUI, `run`,
  `serve` for VS Code, t3code and the relay -- exports
  `OPENCODE_CONFIG_DIR=~/.config/tellico-qwen/opencode-home` (it *replaces*
  the global config directory on 2.5.0; measured within 2 tokens of a clean
  device) and `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1`. Never use
  `OPENCODE_DISABLE_CLAUDE_CODE` or `_PROMPT` instead: they also drop the
  project's own `CLAUDE.md`. Known cost: `_SKILLS` hides a repository's
  `.claude/skills` too (its `.opencode/skills` still load). `opencode-home`
  belongs to this setup: `install.sh` creates it with an empty `AGENTS.md`,
  which shadows `~/.claude/CLAUDE.md` (~45 tokens of header), and `skills/`
  for Tellico's own skills, and nothing personal goes in it. The TUI reads
  its own settings from the same directory, so the launcher links the user's
  `cli.json`, `tui-preferences.jsonc` and `themes` in from
  `~/.config/opencode` -- display-only, never sent to the model -- and
  never `plugins/`, whose server plugins would load into the session.
  `tellico_cli_plugin_overlay` makes the user's relative TUI plugin paths
  absolute, since they would otherwise resolve next to the symlink (without
  python3 there is no overlay, and such a plugin does not load). OpenCode
  2.5 saves a TUI setting by renaming `cli.json.tmp` over `cli.json`, which
  replaces the link with a regular file, so each launch puts a regular
  `cli.json` or `tui-preferences.jsonc` back to the link: a setting changed
  inside a Tellico session lasts until the next launch, and only plain
  `opencode` changes the user's own. MCP servers: the tellico-vscode
  extension writes its "All projects" scope to `~/.config/opencode` and
  says it reaches Tellico sessions too, so for a server it starts
  (`OPENCODE_CALLER=vscode`) `tellico_user_mcp_config` carries that
  directory's `mcp` key, and nothing else of it, into the runtime config.
  Every other launch stays fully isolated; a server meant for every Tellico
  session goes in `opencode-home/opencode.json`, which OpenCode reads as
  the global config under isolation. Pointing the extension's global scope
  there instead would remove the special case.
  `TELLICO_ISOLATE=0` turns all of it off for one launch.
- **Tool permissions.** Every Tellico agent in `config/opencode.json` denies
  OpenCode 2.5's Code Mode: `execute` *and* its namespaces
  (`automation_*`, `classify`, `generate_*`, `opencode_*`). Denying
  `execute` alone turns its 28 namespaced tools into direct ones (+3.9k
  tokens); both together take a build lead from 4,924 to 4,057 tokens
  (measured 2026-12-15). `opencode_worktree_remove` is gated by `edit`, so
  no rule hides it; `plugins/dispatch-balance` drops it from each request's
  tool list (-134 tokens, a trim, not a guard). The workers deny `question`
  (372 tokens; nobody answers a background worker), and a `run` launch
  denies it to the four primaries per launch, because `run` rejects it
  anyway; the TUI and `serve` keep it for leads. Leads state
  `external_directory: allow`, which is today's behaviour: `ask` would be
  rejected outright in `run` and `serve`. A `"*": "deny"` allowlist was
  measured too (3,405) and not adopted here: it also hides `ctx_*` unless
  listed and every skill not named `tellico-*`.
- **Per-launch provider blocks.** Never write a `provider.<id>` entry in the
  runtime config, even just a model `limit`, for a provider the device has
  no credential for: any such entry makes OpenCode list that provider's
  whole catalogue in every model picker (measured on 2.2.5; see the frontier
  lead under "Rejected and removed" in `docs/agents/agents.md`).
- **Agent shells are non-interactive.** The launcher sets `PAGER=cat`,
  `GIT_PAGER=cat`, `GIT_EDITOR=true`, `EDITOR=true`,
  `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`, `NO_COLOR=1`,
  `npm_config_yes=true` and `DEBIAN_FRONTEND=noninteractive` for the
  session, each only when the user has not set it (empty counts as set). A
  pager or editor otherwise hangs a shell tool until its timeout, and
  progress bars and colour fill the context with escape codes. `CI` is
  deliberately not set: tools change behaviour under it, not only output.
- `opencode-tellico serve` runs OpenCode 2's headless API server with that
  same runtime config and no TUI; it is the whole interface of the separate
  `tellico-vscode` extension, which spawns it per window with a random
  `OPENCODE_PASSWORD` and port. Plain `opencode serve` is already private
  (only `--service` registers the shared one), so it gets no `--standalone`,
  which `serve` rejects. Keep Tellico logic in the launcher, not in the
  extension, so the two cannot drift.
- Web search is OpenCode's own `websearch` tool, not an MCP server: an MCP
  server's tool schemas cost tokens on every turn of every agent, and its
  extract tool duplicates `webfetch`. OpenCode reads the provider from a
  `websearch` config key, which `bin/opencode-tellico` sets from
  `TELLICO_WEBSEARCH` (default `tavily`, keyless; `off` sets the key to
  `false`, which removes the tool). Leaving the key unset makes the first
  search open a provider form (Exa, Firecrawl, Parallel, Tavily, TinyFish on
  2.5.0) and the call waits on it, which a worker or a headless server never
  answers. Results go through the `tool_output` cap like any tool: a Tavily
  search measured 2,830 tokens raw and was truncated to 8 KiB. Both primaries
  and workers can search; use targeted results and delegate large independent
  investigations when useful. Verified on 2.5.0 on 2026-12-15 (`tavily`
  returned results with no prompt, `false` removed the tool); `exa`,
  `parallel` and `random` are accepted by the launcher but not verified.
