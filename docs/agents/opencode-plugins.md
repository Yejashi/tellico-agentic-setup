# OpenCode plugins

Read before changing anything under `plugins/`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

## Format and hooks

This setup is OpenCode 2 only, and is verified against 2.5.0
(`TELLICO_OPENCODE_MIN` in `lib/checks.sh`). `opencode-tellico` refuses
OpenCode 1, which would ignore most of its runtime config without a word, and
`./doctor.sh` fails on it and warns on an older 2.x. Do not add OpenCode 1
code paths back.

Each server plugin is a directory, `plugins/<name>/index.js` plus a
`package.json`: OpenCode 2 refuses a bare file ("configured plugin path must
be a directory"). The default export is `{ id, setup }`; 2.5.0 calls `setup`
and never a `server` export (probed 2026-12-15). Hooks register on the
context (`context.tool.hook("execute.before", fn)`, `"execute.after"`,
`context.session.hook("context", fn)` for system lines as
`{ type: "text", text }`), a throw in `execute.before` blocks the call with
its message shown to the model, and `setup`'s returned function disposes the
registrations. An `execute.before` event is `{ sessionID, id, tool, input }`.
The tools the plugins key on are `shell`, `subagent` (arguments `agent` and
`sessionID` to resume) and `read` (argument `path`). The guards
deliberately also accept the older spellings `bash`, `task`/`subagent_type`/
`task_id` and `filePath`: 2.5.0 carries a legacy-argument normalizer, and
whether a hook sees arguments before or after it is unverified, so dropping
an old spelling from a security guard could open a hole. `/plugins` is not a
command, so check a server plugin by its effect, not a listing. Plugins are
copied, not rendered: a plugin finds its own files relative to
`import.meta.url`, and `__TELLICO_*__` placeholders do not work inside one.

Never write literal tool-call markup -- the `tool_call` tag, or `function=`
or `parameter=` directly after a `<` -- in a prompt, role, skill, example
or this file. llama.cpp's Qwen tool-call grammar triggers on that text
(ggml-org/llama.cpp#32853, unfixed): the model copies it and the request
ends in a malformed call. Describe calls in prose or as bracketed
pseudo-calls. `plugins/tellico-markup-scrub` defuses the tags in tool
results; nothing defuses them in the system prompt.

## The TUI sidebar panel

`plugins/tui-v2/subagents/tui.js` is the sidebar panel: a row per subagent
with its status, and a click opens that subagent's session, since background
workers otherwise scroll out of view while the lead keeps talking. It may also
import `solid-js` and `@opentui/solid`: OpenCode's runtime maps those
specifiers to its own bundled copies, so it still needs no install. OpenCode 2
loads TUI plugins from the `plugins` list of its CLI config
(`~/.config/opencode/cli.json`), so the launcher passes it in
`OPENCODE_CLI_CONFIG_CONTENT`. That overlay *replaces* arrays rather than
merging them, so `tellico_cli_plugin_overlay` copies the user's own list in
first (reading cli.json as JSONC) and prints nothing when it cannot, in which
case the panel is skipped rather than the user's plugins dropped. A TUI plugin
there is a directory whose `tui.js` default-exports `{ id, setup(context) }`;
`context.ui.slot({ append: "sidebar.content", render })` places it,
`context.data.session` (`family`, `status`, `get`) is reactive so no
polling is needed, and `context.ui.router.navigate({ type: "session",
sessionID })` opens a session. Verified 2026-10-09 in a real 2.0.26 TUI under
tmux: the row showed a running worker, and clicking it opened the worker's
session; not yet rechecked on 2.5.0. OpenCode 2 hides the sidebar by default;
`ctrl+x b` shows it. Nothing binds `variant.list` any more (2.5.0's default
is none); it is reachable from the command palette.

## What each plugin does

- `plugins/` enforces what the prompts can only ask for, and exists only for
  things config cannot express. `secret-guard` blocks reads of the API key,
  `client.env` and SSH private keys: OpenCode's permission schema gates
  `edit`, `bash`, `webfetch`, `doom_loop` and `external_directory` but has no
  pattern gate for `read` at all, and both workers run `"*": "allow"`, so
  without it a credential can reach a worker report and from there the lead's
  context and `.agent/PLANS.md`. It also blocks `/proc/*/environ` and a bare
  `env`/`printenv`, `export -p` or `set`, because the launchers export keys
  into the environment the agent's shell inherits; it reads the command with
  git-guard's shell lexer (`judge.js`, loaded from the sibling plugin
  directory, the check skipped if it cannot be), so only words in command
  position count, never quoted text, heredoc bodies or `python3 -c`
  payloads. `dispatch-balance` trims one tool and traces metadata; it never requires work merely to occupy a
  server. Keeping the overhead agents (compaction, summary, title) from
  thinking is not a plugin's job: they run on the quiet model (see
  `docs/agents/thinking.md`); agent-level `options` for them would never be sent.
  All are allowlist-first
  like every check here: a form they cannot recognise is allowed through rather
  than guessed at. They are registered through `__TELLICO_PLUGIN_DIR__` in
  `config/opencode.json`, substituted to an absolute path at install time
  because a relative path would resolve against whatever OpenCode considers the
  config root. A plugin the config names but the install did not copy is
  silently skipped by OpenCode, which is why `tellico_check_config` fails on a
  missing one rather than warning.
- `plugins/dispatch-balance` adds nothing to any prompt: the dispatch
  guidance is the orchestrate role tail's alone (it used to push a second
  copy onto every orchestrate request). It never nudges serial dispatch,
  unequal task sizes or idle workers. Its context hook
  drops `opencode_worktree_remove` from the tool list (see Tool
  permissions in `docs/agents/launcher.md`). Optional `TELLICO_AGENT_TRACE` writes metadata-only
  tool/dispatch timing to an absolute JSONL path; no prompts, arguments or
  outputs. A dispatch's duration is its acknowledgement, not the worker's run
  (`completion_observable: false`). It is not model timing, real node
  occupancy, or proof of task success. Trace failures never fail work.
- `plugins/disk-guard` blocks a write-type tool call when the target's
  filesystem has less than 64 MiB (or twice the content) free, and says
  the disk is full. On a full disk OpenCode's write creates the file and then
  fails to fill it, reports only "Unable to write", and leaves a 0-byte file;
  on 2026-10-14 a lead read that as a broken tool, argued with itself and
  looped. A throw in `execute.before` blocks the call before the file
  exists (verified on 2.0.26, and `statfsSync` works in its runtime).
  Allowlist-first: an unmeasurable path is let through.
  `TELLICO_DISK_MIN_FREE` raises the floor, for tests only.
- Four more plugins act on tool calls or a session's first prompt
  (OpenCode 2.5.0 hooks, verified 2026-12-15). Three of them cost no prompt
  tokens until a tool runs; `tellico-orientation` adds one entry of up to
  about 1,100 characters (~250 tokens) per session, after `<env>`.
  `tellico-git-guard` throws in `execute.before` on the shell commands that
  destroy work in one step (`git reset --hard`, `checkout --`/`.` except
  `--ours`/`--theirs`, `restore` without `--staged`, `clean -f`, force
  push unless `TELLICO_ALLOW_FORCE_PUSH=1`, `commit --no-verify`,
  `branch -D`, `stash drop|clear`, `rm -r` of `/`, home or the session
  root, `pkill`/`killall` of every python or node, `docker system
  prune`/`volume rm`), even when the user asked: its message says to give
  the user the command instead, and core 14.3 and the devops skill say the
  same, so the model never asks leave for something it cannot run. Its
  "instead" text must agree with the prompts -- no stash, other resets or
  rebase. `judge.js` lexes the command as shell, and anything it cannot
  read runs. `tellico-orientation` puts one `tellico.project` instruction
  entry per session (branch, a *count* of uncommitted files -- core 14.1
  still runs `git status --short` -- progress file, nested AGENTS.md,
  detected check commands, CI run lines) from the prompt hook, which
  core.md section 3.2 relies on. It names a progress file only when
  AGENTS.md calls it one in so many words or its name says progress, plan,
  status or handoff, because the core has the agent overwrite that file.
  `tellico-edit-check` appends a syntax check's problems to an edit or
  write result (append to `result.content`: `output` is shadowed whenever
  content has parts); silent when clean or when the checker is missing, and
  TypeScript is skipped. Its Python checkers run as `python3 -I`, since
  `-c` otherwise imports a `yaml.py` from the project under edit.
  `tellico-markup-scrub` puts a zero-width space after the `<` of
  tool-call tags in read/grep/shell/web results and, from the context hook,
  in the text of every outgoing message (a background command's output and
  a worker's report arrive as `<background-result>` messages that
  `execute.after` never sees; context-hook changes are not stored), and
  takes it back out of edit and shell arguments, so a copied string still
  matches the file (llama.cpp #32853). git-guard, orientation and
  edit-check keep their logic in a second module so `index.js` exports
  only `{ id, setup }`; markup-scrub is a single `index.js`.
  `TELLICO_GIT_GUARD=0`, `TELLICO_ORIENTATION=0` and
  `TELLICO_EDIT_CHECK=0` turn the first three off; the scrubber has no
  switch.
- `plugins/loop-guard` stops a reply that has fallen into a repetition loop.
  Such a step never ends by itself on this model: it re-emits one paragraph
  until the 32,768-token output cap, holding a shared slot for minutes. Over
  90 stored sessions (2026-10-14) 16 of 2,861 long parts looped, mostly in
  workers' reasoning, the worst a 483-character paragraph for 121,709
  characters. The detector (`detector.js`) fires when >= 95% of the 50-char
  shingles in the last 1,500 characters already appeared earlier in the part,
  twice running; on that history it fired on exactly those 16 and on nothing
  that was merely quoting. Index every earlier position: sampling them missed
  that 483 = 7 x 69 loop. Do not replace it with a sampler: DRY and presence
  penalties punish reproducing context, which the edit tool requires. On a
  loop it interrupts the step (which also drops the upstream request and
  frees the slot) and prompts the session to act; for a worker it prompts the
  *lead* instead, since only the lead can re-scope or redo the task. On
  2.0.26 (foreground dispatch, verified with a looping stub) the interrupt
  made the lead's subagent call fail with only "Subagent cancelled"; on
  2.5.0 that call returned at dispatch, so the note is how the lead learns
  the report is incomplete. Whether the stopped worker's own
  `<background-result>` also wakes the lead is not measured. At most 3 notes per
  session per 30 minutes *without progress*: a successful tool call clears
  the count, because a lead stopped silently on its fourth loop sat idle
  until the user typed "continue". The same plugin nudges a lead that ends
  its turn on an announced step ("Now let me add the tests.") with no tool
  call, once until it next makes progress (`stall.js`: 6 of 2,432 stored
  turn endings, all real, none waiting on a worker -- those name what they
  wait for and are excluded; workers are never nudged, their text is their
  report). Those endings predate background dispatch, so a lead with a
  worker still executing is never nudged either: on 2.5.0 it is told to end
  its turn while workers run, and each report wakes it. `TELLICO_LOOP_GUARD=0` turns both off.
