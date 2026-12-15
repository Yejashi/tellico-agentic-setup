# The Crush harness (`crush/`)

Read before changing anything under `crush/` or `bin/crush-tellico`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

- `crush/` is the Crush harness, and it is the one piece here that writes
  outside `~/.config/tellico-qwen`. Crush merges `./.crushrc`, `./crushrc` and
  `$XDG_CONFIG_HOME/crush/crushrc` and has no config flag or environment
  variable, so there is nothing to point at a private directory the way
  `OPENCODE_CONFIG` and `PI_CODING_AGENT_DIR` are pointed. Relocating the
  search with `XDG_CONFIG_HOME` is the obvious trick and is wrong: the variable
  is inherited by every command the model runs through the `bash` tool, which
  would send the agent's own `git`, `nix` and `gh` to a configuration directory
  that only has Crush in it. So `install.sh` appends one marked line to the
  user's own `crushrc` and `uninstall.sh` removes exactly that line and the
  comment above it. Because that file is the user's, the fragment sets nothing
  that is not about Tellico -- no `option default-providers`, no `permissions
  allow`. `doctor.sh` has a `crushrc` check because this is the only harness
  that can be half-installed.
- `crushrc` is Bash, which is the only reason `crush-tellico` can work: Crush
  has no flag that selects a model for an interactive session, so the launcher
  exports `TELLICO_LEAD_NODE` and `TELLICO_THINK` and the fragment reads them.
  That depends on Crush loading its configuration once per invocation, which
  v0.98.1 does -- a plain `crush` starts no background server, verified by
  watching for its socket. If a future version delegates to the shared server
  the way OpenCode 2 does, a second session's `--think` would be silently
  ignored and the levels would have to become providers instead.
- Four Crush providers, not two. `extra_body` is per provider, so the thinking
  level cannot vary per model on one provider; `tellico-N` carries the
  session's level and `tellico-N-quiet` has thinking off and holds the
  *small model* slot, which Crush uses for titles and auto-summarize. That is
  the same rule the quiet model enforces under OpenCode.
- The Crush models are deliberately not `--can-reason`. Crush's own
  `--reasoning-effort` accepts `low`, `medium` and `high`; the Qwen3.8 template
  accepts `low`, `medium` and `xhigh` and raises `Unexpected reasoning effort`
  on `high`. Marking the model as reasoning-capable would put a value in the UI
  that the server rejects, so the level travels in `extra_body` and Crush adds
  nothing of its own.
- `option request-timeout 3600`. Crush's default is 60 seconds of inactivity,
  and prompt reading counts as inactivity: at the ~1050-1500 tok/s prefill of
  the 2026-10-11 engine at `-b`/`-ub` 1024 (2026-10-13; 1300-1900 at 2048) a
  cold 110k-token prompt still waits 75-105 seconds for its first token (four
  minutes on the engine before it), so every deep
  session would die on the default. It is the same thing `headerTimeout` and
  `chunkTimeout` do in `config/opencode.json`.
- `crush/hooks/secret-guard.sh` is POSIX sh because Crush exports
  `CRUSH_TOOL_NAME`, `CRUSH_TOOL_INPUT_FILE_PATH` and
  `CRUSH_TOOL_INPUT_COMMAND`, so the guard needs no JSON parsing and no
  toolchain. Exit 2 blocks the call with stderr as the reason the model sees;
  any other non-zero exit is a non-blocking warning, so a bug lets the call
  through rather than wedging the session -- the same under-enforcing failure
  mode as the other two guards. Keying on the normalised file path rather than
  each tool's own argument means a new file tool is covered the day Crush adds
  one. Crush documents that `PreToolUse` fires only on the top-level agent's
  tool calls, which covers everything while Crush has no subagents; when PR
  3098 lands, this stops covering them.
- `crush/hooks/fetch-guard.sh` exists because Crush checks for
  auto-summarize only between steps, from the previous step's usage, and
  nothing checks a request's size before it leaves. Three `fetch` calls with
  `format: "html"` in one batch took a session from 62k to 149k tokens in a
  single step; the server rejected it, and the summary request failed the same
  way because it carries the whole history, so the session was lost. The hook
  rewrites the first html fetch of a session to markdown through
  `updated_input` (a shallow merge, so no JSON parsing) and blocks any later
  one. It does nothing unless `TELLICO_LEAD_NODE` is set, because the fragment
  that registers it runs in every Crush session the user starts.
