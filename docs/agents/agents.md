# Agents, dispatch and prompts

Read before changing an agent in `config/opencode.json`, `prompts/`, `skills/`
or how leads dispatch workers. The rationale and measurements behind the
prompts are in `docs/prompt-architecture.md`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

## Agents and dispatch

- Agents: two primaries per node plus two node-pinned workers.
  `build-tellico-0|1`, the launcher's default, implements and verifies
  directly with delegation denied; `orchestrate-tellico-0|1`
  (`--orchestrate`, or `TELLICO_SOLO=0`) has the same direct tools and may
  also delegate. Both
  list tools explicitly rather than blanket allow, retaining OpenCode's
  external-directory behavior. Primaries default to 200 steps; `--steps`
  extends both, while workers remain bounded at 200. Repository-specific
  instructions can still restrict checks or Git to a worker. Do not override
  those by changing the client permission configuration alone. What the
  agents are told to do lives in `prompts/` and `skills/`, not here.
- The default engineer does ordinary reads, edits, checks and authorized Git
  itself; delegate substantial independent units only when it helps finish
  correctly. Keep exact write scopes and one shared build/Git owner. Idle
  workers are acceptable. Optimize verified completion time, not occupied slots.
- Subagents always run in the background on OpenCode 2.5 (measured
  2026-12-15): the subagent call returns at once with a sessionID, and the
  worker's report arrives later as a `<background-result>` user message that
  wakes the lead -- in the TUI, in `serve` and in `opencode run`, which waits
  for the report and runs another lead turn. There is no foreground mode:
  `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` no longer exists in the binary,
  and the launcher's old `TELLICO_BACKGROUND_SUBAGENTS` switch is gone with
  it (the tellico-vscode extension still sets it from its "Background
  subagents" setting, which is now a no-op there and should be removed). Earlier releases blocked a tool-call batch until every worker reported,
  and Tellico chose that on 2026-10-14 because leads mishandled background
  bookkeeping (reports still owed, notifications mid-turn, the status file
  racing commits, one lead looping over it); that risk is back by necessity,
  so `prompts/roles/orchestrate.md` (its "How dispatch works here") tells the
  lead that a dispatch return is an acknowledgement, that the report arrives as a
  `<background-result>` message, not to poll, sleep or dispatch again to
  check, and to do independent work or end the turn naming what it waits
  for.
- The lead and same-numbered worker share a node. Prefer the far worker while
  the lead is generating, but other users may occupy either server. Current
  measurements show aggregate gains for two requests on the 2026-10-11 engine;
  do not claim all sharing halves speed or that an untracked node is idle.
- Consecutive work in one subsystem may resume a worker by passing the
  `sessionID` its dispatch returned. Use a fresh session for unrelated work
  or stale/crowded context; continuity is not a cache guarantee.

## Prompts

- **Prompts: one shared core, role tails, skills.** The rationale, the
  evidence and how to measure a change are in `docs/prompt-architecture.md`;
  the rules are these. *Cache layout:* all six Tellico agents' `prompt` is
  the byte-identical `{file:./prompts/core.md}` (a test enforces it), and
  `plugins/tellico-roles` rewrites OpenCode's `# Your Model` block (name
  and provider differ between a lead's and a worker's provider) to the
  model id alone from the context hook, so leads and workers share the
  server's prompt cache up to the end of `<env>`. Without that rewrite the
  prefix ends at the core. Nothing
  launch-specific goes in any prompt, role or skill -- no node numbers,
  hosts, levels, dates, modes or placeholders; per-launch facts travel in
  the runtime config or a plugin. Role differences go *after* `<env>`:
  `prompts/roles/{build,orchestrate,worker}.md`, which `plugins/tellico-roles`
  sets as each agent's `instructions` through `context.agent.transform`
  (subagents included, and t3code's `build` under `TELLICO_T3CODE`), never
  a second `{file:}` in a role's prompt. That transform runs before OpenCode
  adds the config's agents and `editor.update()` creates a missing agent, so
  the plugin updates only ids the installed `opencode.json` defines.
  Per-session facts are instruction entries
  (`context.session.instructions.entry.put`), which a change re-delivers as
  a `<system-update>` message instead of rewriting the system text.
  *Prompt sets:* `lean` (default) is core plus role, ~9.4k + 0.9-1.9k
  tokens; `TELLICO_PROMPT_SET=full` (`--prompt-set full`) appends
  `prompts/core-extended.md` (~11.8k) per launch, one string for all six
  agents and t3code's build, with absolute paths. Keep full only if graded
  runs show it pays. *Skills:* `skills/tellico-*` install into
  `opencode-home/skills/`, read as
  `<OPENCODE_CONFIG_DIR>/skills/<name>/SKILL.md`, so only isolated sessions
  list them; only the description is always on. One rule in one place --
  a skill must not contradict the core -- and no graded-eval topics in
  skills or examples. `tests/prompts.test.mjs` checks the forbidden
  strings, the shared core and size ceilings; raise a ceiling only with the
  measurement that justifies it.

## Rejected and removed

- Codex *running the Qwen model* was evaluated and rejected, so do not reach
  for that again: 0.153.4
  exposes no spawn, task or agent tool to the model even with
  `multi_agent_v2` enabled, and `enable_fanout` is removed. It parallelises
  shell commands inside one conversation, which costs no model slots, so a
  Codex session is one node and cannot use the two workers this setup exists
  for -- strictly less parallel than OpenCode here. The gateway keeps
  `/v1/responses` and `fold_system_items` because they are generic
  Responses-API support, not Codex-specific. (Codex as a hosted lead over the
  workers did work; the whole frontier-lead approach was later removed, see
  below.)
- **The frontier lead is gone** (removed 2026-12-15, the user's decision):
  a hosted model leading the Qwen workers -- first the `claude-tellico` /
  `codex-tellico` MCP bridge, then `frontier-tellico` in OpenCode with
  `plugins/frontier-guard`, `prompts/frontier.md`, `tellico-savings`, the
  relay's `POST /tellico/usage` and Grafana's Frontier savings dashboard.
  Do not reintroduce a hosted lead. `install.sh` and `uninstall.sh` both
  delete what older installs left: the files, the frontier staff
  (`tellico-staff`, `frontier/`, `plugins/frontier-staff`,
  `plugins/tui-v2/staff` and its state directory), the savings ledger and
  price cache, and t3code's `tellico-frontier` instance with its picker
  preferences. Both leave the staff's libraries under `staff/`, which are
  user data, and never touch the `tellico` instance's preferences;
  `dashboard/grafana/datasource.yaml` deletes the retired data source;
  `opencode-tellico --frontier` exits 2 with a pointer to `--orchestrate`.
  Two facts measured for it still hold for any provider: a per-launch
  `provider.<id>` entry, even just a model `limit`, makes OpenCode list
  that provider's whole catalogue in every model picker (2.2.5), so never
  write one for a provider the device has no credential for; and a
  session's own permission rules (t3code's full-access `*: allow`) beat an
  agent's deny (2.2.5, 2026-11-14; still so on 2.5.0). Without session rules,
  2.5.0 removes a denied tool from the list the model sees (`edit: deny`
  drops `edit` and `write`; `task: deny` drops `subagent`) rather than
  listing it and refusing at call time as earlier 2.x did. The permission
  keys in `config/opencode.json` keep the older names `task` and `bash`:
  2.5.0 maps them to `subagent` and `shell` (a build lead has no subagent
  tool, and `shell` runs under `bash: allow`, both measured), while the new
  names as permission keys were never tested -- check by effect before
  renaming them.
