# Magic Context

Read before changing the pinned Magic Context version,
`config/magic-context.jsonc` or `pi/settings.json`'s packages. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

- Magic Context is on by default in `opencode-tellico` and `pi-tellico`;
  `--no-magic-context` (or `TELLICO_MAGIC_CONTEXT=0`) turns it off for
  OpenCode. The launcher names `@cortexkit/opencode-magic-context` at a
  pinned version in its runtime config, not in `config/opencode.json`, so
  that switch can leave it out: the package comes from npm, which OpenCode
  fetches itself, and the switch is how to start without the network. Name
  only that package there. A runtime `plugin` list is
  *appended* to the installed file's list, and on 2.0.26 a plugin named in
  both loaded twice (probe plugins whose hook wrote a marker). 2.5.0 loads a
  local plugin named in both once (re-probed 2026-12-15); an npm package
  named twice is untested, so still name only that package. Its historian is a hidden child session that holds a cluster slot,
  so `config/magic-context.jsonc` routes it through a worker provider with
  `variant: off`; the quiet model does not cover it because the launcher
  assigns that only to OpenCode's own overhead agents. The plugin reads only
  `$XDG_CONFIG_HOME/cortexkit/magic-context.jsonc`, so `install.sh` links
  that path to the installed copy and never overwrites a user's own file
  there; `doctor.sh` reports which is in use. With it on, OpenCode's
  compaction is off for the whole session, workers included, and
  `compaction.reserved` is inert. The per-request cost, measured on 2.5.0
  with 0.49.143 and the installed `light` preset, is about 1,000 tokens of
  guidance plus 2,000 of `ctx_*` tool schemas on a lead (+3.05k) and about
  1.5k on a worker (three `ctx_*` tools).
  The version is pinned at **0.49.143**: under 0.47.0 on OpenCode 2.5.0 the
  historian's child session returned no output ("Historian returned no
  assistant output"), its completion woke the lead as a background result
  again and again (16 historian runs, 16 woken lead turns in one turn of a
  stub session), and it ran at xhigh despite `variant: off`. 0.49.143 fixed
  all three. `config/magic-context.jsonc` also sets `cache_ttl: never` --
  with a TTL the plugin rewrites history when it guesses the provider cache
  went cold (a 15 s TTL broke the cached prefix at message 4; `never` did
  not), but a llama.cpp slot keeps its prompt until it is reused -- and
  `execute_threshold_percentage: 70` (of the plugin's usable window, 139,264
  here) instead of 65.
- Under pi it is `npm:@cortexkit/pi-magic-context` in `pi/settings.json`'s
  `packages`; pi installs it into `~/.config/tellico-qwen/pi/npm` on the
  next start, and the extension cancels pi's own compaction itself, so
  `compaction.reserveTokens` only matters when it is not loaded. Keep both
  packages at the same version: they share one SQLite database and
  mismatched versions block each other's migrations (a test enforces it).
  The pi historian is a child `pi --print` that inherits
  `PI_CODING_AGENT_DIR`, so `historian.pi` names `tellico-1`/`tellico-0`
  with `thinking_level: off` -- pi has no worker providers. Historian model
  settings are honoured only from the user-level config, never a project's
  `.cortexkit/`. Crush has no Magic Context port.
