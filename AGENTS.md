# AGENTS.md

Client-side setup that points OpenCode at two self-hosted Qwen3.8-27B servers
(GSQ-RCO IQ3_S, with a DFlash2 drafter) on the Tellico cluster. This repo installs files onto the client device; it does not
run the servers.

This file is sent with every request of every agent session opened here, so it
holds only what every task needs. The rationale, the measurements and each
subsystem's detail are in `docs/agents/`: read the file for a subsystem before
changing it (the list is at the end). New detail goes there too, with a line
here only when every task needs it; keep this file under 20 KB.

## Commands

- `./doctor.sh` — check everything the client needs, in dependency order. Run
  this first when something is broken. Its `installed` line reports whether the
  installed copies still match this checkout; a `stale:` or `absent:` there
  means something was changed here and never installed.
- `./install.sh --no-start` — install files only. Use this when a session is
  live: plain `./install.sh` restarts the SSH tunnel and drops it.
- `./install.sh` — full install, including tunnel restart and validation.
- `sh tests/run.sh` — offline regression suite (Node 22+ and Python 3); GitHub
  Actions runs it too. No live services or credentials required.
- `sh -n <script>` — POSIX shell syntax check.
- `python3 -m json.tool config/opencode.json` — validate the config before
  installing it.
- `opencode debug config` — show the config OpenCode actually resolved.
- `tellico-qwen-tunnel status` / `doctor` — check the live tunnel.
- `gateway/install-gateway.sh` — install the API gateway on this host. Safe
  while a session is live: it never restarts the tunnel.
- `tellico-gateway status` / `doctor` / `logs` — check the live gateway.
- `python3 -m py_compile gateway/tellico_gateway.py` — syntax check the gateway.
- `remote/install-remote.sh` — install the phone-facing OpenCode server on this
  host. Safe while a session is live: it never restarts the tunnel or the
  gateway, and a rerun keeps the existing password so a paired phone and the
  proxy's hash stay valid.
- `tellico-remote status` / `doctor` / `logs` — check the live remote server.
  Both `status` and `doctor` probe the published URL and say so loudly if it
  answers without a password.
- `relay/install-relay.sh` — install the phone relay beside the gateway; safe
  while sessions are live (no gateway, tunnel or proxy restart).
  `tellico-relay status` / `logs` check it. `./install.sh --no-start
  --remote-control` turns publishing on for a device.
- `dashboard/install-dashboard.sh` — install the usage dashboard beside the
  gateway; safe while sessions are live. `tellico-dashboard status` /
  `report [1h|6h|24h|7d|30d]` / `logs`.
- `tellico-remote caddy` — the reverse-proxy snippet for this host, with its
  bcrypt hash filled in. Never commit a real hash.

`shellcheck -s sh` is the linter, and it is installed on this host; the
scripts carry `# shellcheck disable=` directives. Some findings predate any
change (SC1007 on the launcher's `CDPATH= cd` line, for one), so compare new
findings against origin/main rather than expecting a clean run. Do not claim a
shellcheck result without running it.

## Hard constraints

Every shell script here is `#!/bin/sh`. Write POSIX shell, not bash: no arrays,
no `[[ ]]`, no `local`, no `${var,,}`. The cluster-side repo (`qwen38-cluster`)
is bash and its nodes run bash 4.2 — keep the two straight.

`plugins/` and `gateway/tellico_gateway.py` are the two exceptions.

The plugins are plain ES-module JavaScript with no imports beyond node's own
builtins. Keep them that way: OpenCode loads them with its own bundled runtime,
so there is no npm install, no build step and no node on the client, and
`install.sh` only has to copy the files. A TypeScript plugin, or one with a
dependency, would mean a toolchain on every client device. They must also never
throw except where a throw is the point: a bug in a plugin that runs on every
tool call would break every session.

This setup is OpenCode 2 only, and is verified against 2.5.0
(`TELLICO_OPENCODE_MIN` in `lib/checks.sh`). `opencode-tellico` refuses
OpenCode 1, which would ignore most of its runtime config without a word, and
`./doctor.sh` fails on it and warns on an older 2.x. Do not add OpenCode 1
code paths back.

Each server plugin is a directory, `plugins/<name>/index.js` plus a
`package.json`, whose default export is `{ id, setup }` -- never a `server`
export. Hooks register on the context, and a throw in `execute.before` blocks
the call. Plugins are copied, not rendered, so placeholders do not work inside
one. The guards accept the older tool and argument spellings (`bash`,
`task`/`subagent_type`/`task_id`, `filePath`) beside the current ones; do
not drop one from a security guard. `/plugins` is not a command: check a
plugin by its effect. Hook shapes, the TUI sidebar panel and what every plugin
does: `docs/agents/opencode-plugins.md`.

Never write literal tool-call markup -- the `tool_call` tag, or `function=`
or `parameter=` directly after a `<` -- in a prompt, role, skill, example
or this file. llama.cpp's Qwen tool-call grammar triggers on that text
(ggml-org/llama.cpp#32853, unfixed): the model copies it and the request
ends in a malformed call. Describe calls in prose or as bracketed
pseudo-calls. `plugins/tellico-markup-scrub` defuses the tags in tool
results; nothing defuses them in the system prompt.

`gateway/tellico_gateway.py` is standard library only. Adding a dependency to
it means a virtualenv on every gateway host, so do not.

Never commit credentials. `api-key` and `client.env` are gitignored; keep it
that way and never inline a key into JSON or a unit file.

## Editing config or prompts does nothing until you install

`config/opencode.json`, `pi/`, `crush/`, `hermes/`, `prompts/`, `skills/` and
the `plugins/` files are templates. Every harness reads the installed copies
under `~/.config/tellico-qwen/`, and loads its configuration and extensions
once at startup. A change to this repo has no effect until
`./install.sh --no-start` copies it across, and the user must then restart
their session. Say so explicitly when handing back a change to any of them.
(Hermes is the exception: a reinstall reaches a *live* `hermes-tellico`
session -- see `docs/agents/hermes.md`.) `./doctor.sh`'s `installed` line
names the stale copies.

Rendered files (`config/opencode.json`, `pi/models.json`, `hermes/config.yaml`)
get their URLs, plugin directory and configuration directory from
`tellico_render_config` in `lib/checks.sh` (`tellico_render_hermes_config` for
Hermes), so never hardcode any of them back in. A new placeholder goes there,
never in a caller's own `sed`, and the matching fingerprint has to put it back
or every device reports drift. Never name a placeholder in the prose of a
template: rendering is a plain `sed` over the whole file. Shared checks go in
`lib/checks.sh`, not in one caller. Detail: `docs/agents/install.md`.

## The context coupling

Each server divides one pool across slots, so the per-request limit is
`QWEN38_CTX / QWEN38_SLOTS` on the cluster side. `limit.context` in
`config/opencode.json` must equal that number for both providers. If it is too
high, OpenCode builds a context the server rejects instead of compacting in
time; if too low, context is wasted. The model display names encode it too
(`168k`), so they drift with it. Today that is 344064 / 2 = 172032
(raised from 262144 / 2 = 131072 on 2026-12-14). It is the largest size whose
worst case -- both slots full plus images -- stays under 16,000 of 16,384 MiB
per GPU: 15,960 measured (`tellico-v100` `results/ctx168`), and each further
1k per slot costs ~18 MiB. Do not raise it without repeating that test.

`limit.input` must be set to the same number, and carries `compaction.reserved`
with it: 40,000 today, the 32,000-token output allowance plus slack for one
more turn's tool results. Without `limit.input`, `reserved` is read and thrown
away, and lowering `limit.output` to bound a runaway would *raise* the
compaction threshold into requests the server rejects. The formula and why:
`docs/agents/context.md`. `TELLICO_GATEWAY_CONTEXT` is derived from
`config/opencode.json` when the gateway is installed, so a change here means
rerunning `gateway/install-gateway.sh` too.

Those cluster-side values live in `/data/gclab/qwen38/service.env`, outside both
repos. Changing the model, slot count, micro-batch or speculative decoding there
changes what fits, which changes this repo. The model id (`qwen3.8-27b-gsq-iq3s`) is
the cluster's `QWEN38_MODEL_ALIAS` and appears in `config/opencode.json`,
`bin/opencode-tellico`, `bin/tellico-look`, `lib/checks.sh`,
`config/magic-context.jsonc` and the gateway defaults; a model swap touches
all of them.

## Prompts and the cache layout

What the agents are told to do lives in `prompts/` and `skills/`, not here.
The rules (detail in `docs/agents/agents.md`, rationale and evidence in
`docs/prompt-architecture.md`):

- All six Tellico agents' `prompt` is the byte-identical
  `{file:./prompts/core.md}` (a test enforces it), and `plugins/tellico-roles`
  rewrites OpenCode's `# Your Model` block to the model id alone, so leads and
  workers share the server's prompt cache up to the end of `<env>`.
- Nothing launch-specific goes in any prompt, role or skill -- no node
  numbers, hosts, levels, dates, modes or placeholders; per-launch facts
  travel in the runtime config or a plugin.
- Role differences go *after* `<env>`: `prompts/roles/{build,orchestrate,worker}.md`,
  set as each agent's `instructions` by `plugins/tellico-roles`, never a
  second `{file:}` in a role's prompt. Per-session facts are instruction
  entries, not system text.
- `lean` (core plus role) is the default prompt set; keep
  `TELLICO_PROMPT_SET=full` (`prompts/core-extended.md`) only if graded runs
  show it pays.
- `skills/tellico-*` install into `opencode-home/skills/`; only a skill's
  description is always on. One rule in one place -- a skill must not
  contradict the core -- and no graded-eval topics in skills or examples.
- `tests/prompts.test.mjs` checks the forbidden strings, the shared core and
  size ceilings; raise a ceiling only with the measurement that justifies it.

## Architecture map

- **Harnesses.** OpenCode through `bin/opencode-tellico` is the main one; pi
  (`pi/`), Crush (`crush/`) and Hermes (`hermes/`) each have their own
  launcher and doc. Pi is single-agent; Hermes is the only other one with
  subagents.
- **The launcher** selects the lead node (stable per device, from
  `$USER@$(uname -n)`, for prompt-cache affinity; `0`/`1` and
  `TELLICO_LEAD_NODE` win) and injects runtime config via
  `OPENCODE_CONFIG_CONTENT`. It isolates every session from the user's own
  OpenCode and Claude Code setup (`OPENCODE_CONFIG_DIR` is
  `~/.config/tellico-qwen/opencode-home`; `TELLICO_ISOLATE=0` turns it off),
  makes agent shells non-interactive, sets the web search provider and, on
  `run` launches, denies `question` to the primaries. Denying Code Mode
  (`execute` plus its namespaces) is per agent in `config/opencode.json`,
  not the launcher. Never write a per-launch `provider.<id>` block, even just
  a model `limit`, for a provider the device has no credential for:
  OpenCode then lists that provider's whole catalogue in every model picker
  (2.2.5). `opencode-tellico serve` is the whole interface of the
  `tellico-vscode` extension: keep Tellico logic in the launcher, not the
  extension.
- **Agents.** `build-tellico-0|1` (the default; delegation denied) and
  `orchestrate-tellico-0|1` (`--orchestrate`) per node, plus two node-pinned
  workers; a lead and the same-numbered worker share a node. Prefer the far
  worker while the lead is generating, but other users may occupy either
  server: do not claim all sharing halves speed or that an untracked node is
  idle. On OpenCode 2.5
  every subagent runs in the background: the dispatch returns at once and the
  report arrives later as a `<background-result>` message. Delegate
  substantial independent units only when it helps. Keep exact write scopes
  and one shared build/Git owner; idle workers are acceptable. Optimize
  verified completion time, not occupied slots. A hosted (frontier) lead was removed on
  2026-12-15 and Codex on the Qwen model was rejected: do not reintroduce
  either.
- **Thinking** is a model *variant*: `off`, `low`, `medium` and `xhigh` are
  the only levels the template accepts. Only `extraBody` reaches the server;
  the workers declare no installed variant; the overhead agents run on the
  `-quiet` model twin, which must keep having no variants. Every request sends
  `preserve_thinking: false`; only the work model also sends the 8192-token
  reasoning budget (the quiet model does not).
- **Plugins** enforce what prompts can only ask for: `secret-guard`,
  `disk-guard`, `loop-guard`, `tellico-git-guard`, `tellico-markup-scrub`,
  `tellico-edit-check`, `tellico-orientation`, `tellico-roles`,
  `dispatch-balance` and `remote-control`. All are allowlist-first: a form
  they cannot recognise is let through. A plugin the config names but the
  install did not copy is silently skipped, so `tellico_check_config` fails
  on it.
- **Magic Context** is on by default (`--no-magic-context` off), pinned in the
  launcher's runtime config, never in `config/opencode.json`; the OpenCode and
  pi packages must stay at the same version. With it on, OpenCode's own
  compaction is off.
- **Connection.** `TELLICO_MODE` in `client.env` is `tunnel` or `gateway`, and
  `--connection` switches one launch; the session is identical either way, so
  a change must hold for both. `bin/tellico-qwen-tunnel` owns the SSH control
  socket and forwards -- no ad-hoc tunnels (the one exception is
  `bridge/tellico-bridge`). `config/gateway-url` is the single source of the
  gateway URL.
- **Gateway** (`gateway/`): an OpenAI-compatible endpoint with per-user keys.
  Its job is admission control, not throughput (`MAX_INFLIGHT` 3 of the four
  slots, leads before `X-Tellico-Role: worker`). It must never start, stop or
  restart the tunnel. New log fields go *after* `out=`. `dashboard/` binds
  loopback only.
- **Sessions and the phone.** A session belongs to the OpenCode process
  running it, so live viewing and steering only work through that process:
  `remote/` runs on the always-on host, and the relay reaches other machines'
  sessions through `plugins/remote-control`. The relay can ask a plugin for
  exactly a prompt or an interrupt, for a session that plugin runs: do not
  widen that.

## Read before changing

- `docs/agents/install.md` -- before changing `install.sh`, `uninstall.sh`,
  `doctor.sh`, `lib/checks.sh` or the rendered placeholders.
- `docs/agents/context.md` -- before changing `limit.*`, `compaction.reserved`,
  display names or the cluster's context.
- `docs/agents/launcher.md` -- before changing `bin/opencode-tellico`: lead
  node, isolation, tool permissions, shell environment, `serve`, web search.
- `docs/agents/agents.md` -- before changing agents, dispatch, `prompts/` or
  `skills/`; also what was rejected or removed and why.
- `docs/agents/thinking.md` -- before changing variants, `--think`, the quiet
  model or the reasoning budget.
- `docs/agents/opencode-plugins.md` -- before changing `plugins/`.
- `docs/agents/magic-context.md` -- before changing the Magic Context pin or
  its config.
- `docs/agents/pi.md` -- before changing `pi/`.
- `docs/agents/crush.md` -- before changing `crush/`.
- `docs/agents/hermes.md` -- before changing `hermes/` or `bin/hermes-tellico`.
- `docs/agents/connection.md` -- before changing the tunnel, the bridge, the
  connection modes or `config/gateway-url`.
- `docs/agents/gateway.md` -- before changing `gateway/` or `dashboard/`.
- `docs/agents/remote.md` -- before changing `relay/`, `remote/` or
  `plugins/remote-control`.
- `docs/prompt-architecture.md`, `docs/serving-setup.md`,
  `docs/tellico-cluster.md` and `docs/flash-next-evaluation.md` -- the
  prompts' evidence, the serving side, the cluster and the next-model plan.
