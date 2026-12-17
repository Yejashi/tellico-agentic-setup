# The pi harness (`pi/`)

Read before changing anything under `pi/` or `bin/pi-tellico`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

- `pi/` is the whole pi harness: `models.json`, `settings.json`,
  `APPEND_SYSTEM.md` and `extensions/`, installed to
  `~/.config/tellico-qwen/pi` with `PI_CODING_AGENT_DIR` pointing at it. Pi
  reads one directory for all of that, so overriding that one variable is the
  entire isolation mechanism -- there is no per-file override and no merge with
  `~/.pi/agent`, which is why the user's own extensions and skills are not
  loaded in a Tellico session and why uninstalling cannot damage them. Sessions
  are deliberately moved out with `PI_CODING_AGENT_SESSION_DIR`: pi defaults
  them to `<agent-dir>/sessions`, and that would make `uninstall.sh` choose
  between leaving files behind and deleting transcripts.
- Pi is a single-agent harness -- no subagents, no plan mode -- so `pi-tellico`
  is the counterpart of the default `build-tellico` session and there is nothing for
  `prompts/roles/orchestrate.md` or `plugins/dispatch-balance/` to do there. Do not
  try to rebuild the lead/worker split in it.
- `pi/APPEND_SYSTEM.md`, not `SYSTEM.md`: pi's `SYSTEM.md` *replaces* its own
  system prompt, which would throw away everything it says about its own tools.
  Since 2026-12-17 the addendum is the pi version of `prompts/core.md`: the
  same engineering rules, rewritten for pi's tools (`bash` with a timeout in
  seconds, `edit` with `edits[].oldText`, no web search or background flag,
  no subagents). Keep the two in step when changing either. The 10 `skills/`
  are installed into `<config>/pi/skills/` too (pi reads `<agent-dir>/skills/`),
  and `pi/extensions/tellico-guards/` ports the git guard and edit check by
  importing their logic from the installed OpenCode plugins
  (`../../../plugins/...`), so it fails open if those are missing. None of
  this was evaluated on pi beyond a live smoke test; the gains measured for
  build-tellico do not automatically carry over.
- The thinking channel is `compat.thinkingFormat: "chat-template"` plus
  `chatTemplateKwargs`, which puts `enable_thinking` and `reasoning_effort`
  inside `chat_template_kwargs`, the channel this repository already proved
  reaches the Qwen template. Auto-detection would have chosen `"openai"` (a
  top-level `reasoning_effort`) instead. Two other auto-detected defaults are
  wrong for llama.cpp and are set explicitly: `supportsDeveloperRole` would be
  true and send role `developer` where the template wants `system`, and
  `maxTokensField` would be `max_completion_tokens` rather than `max_tokens`.
  Pi has seven thinking levels and the template accepts three, so
  `thinkingLevelMap` maps `minimal`, `high` and `max` to `null`: that marks
  them unsupported, removes them from `/thinking`, and makes a request for
  `high` clamp to `xhigh` instead of reaching the template and raising
  `Unexpected reasoning effort`.
- `compaction.reserveTokens` is 40960 because in pi it is two things at once:
  compaction fires above `contextWindow - reserveTokens`, and the summary's own
  output is capped at `min(0.8 * reserveTokens, maxTokens)`. 40960 gives the
  summary the model's whole 32,768-token allowance and starts compacting at
  131,072, which is the same headroom `compaction.reserved` buys under OpenCode.
  Lowering it tightens both at once, and a truncated summary is the failure
  this repository already paid for once.
- `cacheWarming` is `"off"`. Four slots serve every user of this cluster, so a
  warming request is a slot taken from someone's real work; and it could not
  fire anyway, because warming needs an estimated $0.05 of avoided cache-miss
  cost and this model's declared cost is zero.
- `pi/extensions/secret-guard/` matters more than its OpenCode counterpart, not
  less. Pi has no permission system -- its own security guide says it "does not
  ask for approval before every tool call" -- so nothing else stands between
  the model and the API key, and `models.json` names the key's path in a
  `!cat` command the model can read. Pi's `tool_call` event blocks a call
  outright and a throwing handler blocks it too, so unlike the OpenCode plugin
  this one fails closed.
