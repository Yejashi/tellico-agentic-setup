# Prompts, roles and skills

How a Tellico OpenCode agent is told what to do, why it is built this way,
and how to measure a change to it. AGENTS.md carries the rules in short;
this is the rationale. Everything here is OpenCode 2.5.0 behaviour, verified
on 2026-12-15 in a scratch HOME against a recording stub model unless it
says otherwise.

## What a request carries

Every request an agent sends has one system message, in this order:

1. **The agent prompt.** `prompts/core.md`, the same file for all six
   Tellico agents (`build-tellico-0|1`, `orchestrate-tellico-0|1`,
   `tellico-worker-0|1`), named as `{file:./prompts/core.md}` in
   `config/opencode.json`. It *replaces* OpenCode's own base prompt, so it
   also carries the harness facts that prompt would have given (tool names
   and arguments, truncation notices, what `<system-update>` and
   `<background-result>` messages mean). Under the full prompt set
   `prompts/core-extended.md` follows it.
2. **OpenCode's own sections**: the model identity block (which
   `plugins/tellico-roles` cuts to `# Your Model` and the model id, see
   below), the skills list
   (name and description of each skill), `AGENTS.md` and other
   instructions, the date and `<env>`.
3. **Session instruction entries** from plugins, each as
   `<context key="...">`: today only `tellico.project` from
   `plugins/tellico-orientation`.
4. **The agent's instructions**: its role tail, from `prompts/roles/`, set
   by `plugins/tellico-roles`.

The tool schemas travel beside it. Sizes, counted with the Qwen tokenizer:

| File | Tokens | Always on |
|---|---:|---|
| `prompts/core.md` | 9,366 | yes, every agent |
| `prompts/core-extended.md` | 11,771 | only with `TELLICO_PROMPT_SET=full` |
| `prompts/roles/build.md` | 929 | the build leads |
| `prompts/roles/orchestrate.md` | 1,914 | the orchestrate leads |
| `prompts/roles/worker.md` | 1,067 | the workers |
| `skills/tellico-*/SKILL.md` (10) | 1,284-2,017 each | no: only the name and description are listed; the body loads when the agent calls the `skill` tool |

On top of those come OpenCode's own sections and tool schemas, and Magic
Context's guidance and `ctx_*` tools; `docs/agents/launcher.md` ("Tool
permissions") and `docs/agents/magic-context.md` give their measured sizes.

## The cache-layout rule

llama-server reuses a cached prompt only up to the first token that differs.
A lead and its workers run on the same two servers, so the more of the
system message they share byte for byte, the less each first request has to
read. Hence:

- **The shared core comes first and is byte-identical** for every agent.
  `tests/prompts.test.mjs` checks that all six agents name the same file,
  and `--prompt-set full` writes one prompt string, used for all six and for
  t3code's `build`.
- **Nothing launch-specific goes into a prompt or a skill**: no node numbers,
  host names, thinking levels, dates, modes or `__TELLICO_*` placeholders.
  One such value would fork the prefix between launches, or between a lead
  and its workers. Per-launch facts travel in the launcher's runtime config or
  in a plugin. The test above rejects the common forms.
- **OpenCode's identity block is made the same for every provider.** It
  names the provider ("Tellico 0", `tellico-0` for a lead; "Tellico 0
  worker", `tellico-0-worker` for a worker), so a lead's and a worker's
  system messages would diverge right after the core and share nothing of
  the skills list, AGENTS.md, date and `<env>` behind it. `tellico-roles`'
  context hook replaces it with `# Your Model` and `- Model ID: <id>` for
  the Tellico agents; context-hook changes reach the wire, are never stored,
  and this one is deterministic, so the system text stays byte-stable.
- **What differs per role comes after `<env>`**, as agent instructions set
  by `plugins/tellico-roles` through `context.agent.transform`. A second
  `{file:}` in a role's `prompt` would put the difference before OpenCode's
  own sections and fork the prefix there instead.
- **Per-session facts are instruction entries**
  (`context.session.instructions.entry.put`), which render after `<env>`.
  OpenCode keeps the system text byte-stable within a session: a changed
  entry reaches the model later as a `<system-update>` user message rather
  than by rewriting the system message.

## Prompt sets

`lean` is the default: the core plus the role tail. `full`
(`TELLICO_PROMPT_SET=full` or `--prompt-set full`) appends
`prompts/core-extended.md`, playbooks by task type and worked examples,
roughly doubling the always-on prompt. The launcher writes the full prompt
per launch with absolute paths, because in `OPENCODE_CONFIG_CONTENT` a `./`
path resolves against the working directory. Lean is the default because
every always-on token is paid on every request and pushes the working
context deeper; full is there to be measured against it, and stays only if
graded runs show it pays for itself.

## Skills

`skills/tellico-*` (data, debugging, devops, frontend, long-jobs, refactor,
research, review, testing, writing) install into
`~/.config/tellico-qwen/opencode-home/skills/`, which OpenCode reads as
`<OPENCODE_CONFIG_DIR>/skills/<name>/SKILL.md`. Only isolated sessions see
them (`TELLICO_ISOLATE=0` does not). A skill's description says *when* to
load it; it is the only part paid for on every request. Keep each skill on
one topic, consistent with the core (one rule in one place: a skill and the
core disagreeing on, say, compatibility shims gives a coin-flip outcome),
and free of the topics of graded tasks, which would hand an evaluated agent
the answer and invalidate the comparison.

## Never write tool-call markup

No prompt, role, skill or example may contain the literal tags of a tool
call (the `tool_call` tag, `function=` or `parameter=` after a `<`).
llama.cpp's tool-call grammar for Qwen templates triggers on that text
(ggml-org/llama.cpp#32853, unfixed): the model copies it, the grammar fires
on prose, and the request ends in a malformed call. Describe calls in prose
or as bracketed pseudo-calls, `[shell: rg -n pattern src]`.
`tests/prompts.test.mjs` rejects the tags, and
`plugins/tellico-markup-scrub` defuses them in what tools bring in.

## Why it is built this way

Three sources, gathered on 2026-12-15.

**Research.** Claude Code builds its prompt from about 1,400 small
fragments, and once cut its main prompt from 2,896 to 269 tokens, moving the
rest into task- and tool-specific pieces. Anthropic's context-engineering
guidance asks for the smallest set of high-signal tokens and for a few
diverse, canonical examples instead of a list of edge cases. Open models
invent packages far more often than hosted ones (21.7% against 5.2%,
arXiv 2406.10279), and in SWE-agent one failed edit dropped eventual success
from 90.5% to 57.2%. So: one compact core, numbered concrete rules with the
most important first, prose examples, a short checklist at the end, and the
long playbooks as skills loaded on demand.

**Session mining**, 264 stored Tellico sessions:

- Of sessions that edited files, few ran a test after the last edit:
  1 of 14 real build sessions, 1 of 10 orchestrate, 9 of 18 worker.
- 53 of 1,102 edits missed their `oldString`; the failing ones were longer
  (p90 904 against 629 characters).
- 26% of reads were truncated, with 96 identical re-reads; 137 sleep-polling
  loops; 12 of 85 web fetches were 404s on guessed URLs.
- 148 of 224 final reports used success words, some of them for work that
  had not passed.
- 7 of 18 sessions that compacted did not recover.
- One agent dumped `/proc/<pid>/environ` and exposed `OPENCODE_PASSWORD`.

**Eval failures** of Tellico agents on graded tasks:

- Steps cut off by the reasoning budget were 56-61% of model time in the
  failed runs: arithmetic, dates and permutations deliberated over instead of
  computed.
- Tests were rewritten to match a buggy implementation; standards were
  derived by hand, with no web search or fetch in any of those runs.
- A name required only in a spec table was missed; an import-time error left
  a module unimportable (0 of 17 hidden tests).

These map onto the core's rules: look things up rather than recall them,
compute rather than deliberate, turn a spec into a checklist and check it
mechanically, keep the tree importable, reproduce a bug first, verify with
the project's own commands, report faithfully, and re-plan after three
failed attempts. The mechanical failures went to plugins instead, which cost no prompt
tokens until a tool runs -- `tellico-edit-check` (syntax errors at the
edit), `tellico-git-guard` (destructive commands), `secret-guard`
(`/proc/*/environ`) -- except `tellico-orientation` (the project's own
check commands), which adds one entry of up to about 1,100 characters
(~250 tokens) per session, after `<env>`.

## Plugins and their switches

| Plugin | What it does | Off switch |
|---|---|---|
| `tellico-roles` | Role tails after `<env>`; the identity block cut to the model id | none; without it an agent runs on the core alone |
| `tellico-orientation` | One `tellico.project` entry per session: branch, count of uncommitted files, progress file, detected check commands | `TELLICO_ORIENTATION=0` |
| `tellico-edit-check` | Appends syntax problems to edit and write results | `TELLICO_EDIT_CHECK=0` |
| `tellico-git-guard` | Blocks commands that destroy work in one step | `TELLICO_GIT_GUARD=0`; `TELLICO_ALLOW_FORCE_PUSH=1` for force pushes |
| `tellico-markup-scrub` | Defuses tool-call tags in tool results and in every outgoing message | none |
| `secret-guard` | Blocks reads of keys, `client.env`, SSH keys, `/proc/*/environ`, and whole-environment dumps | none |
| `loop-guard` | Stops repetition loops, nudges stalled leads | `TELLICO_LOOP_GUARD=0` |
| `disk-guard` | Refuses writes on a full disk | none (`TELLICO_DISK_MIN_FREE` raises the floor, for tests) |
| `dispatch-balance` | Drops `opencode_worktree_remove` from the tool list; optional trace | none; `TELLICO_AGENT_TRACE` turns the trace on |
| `remote-control` | Publishes the sessions this process runs to the phone relay, and takes a prompt or an interrupt back | off unless `TELLICO_REMOTE_CONTROL=1` (`--remote-control`, or `install.sh --remote-control` for every launch); `--no-remote-control` for one launch |

## Measuring a change

**Static size.** Count the files' tokens with the model's own tokenizer:
POST `{"content": "..."}` to llama-server's `/tokenize` on a tunnel port
(with the API key), or load the model's `tokenizer.json` with Python's
`tokenizers` package. Characters divided by four is not close enough for
code-heavy text.

**What a request actually carries.** Capture it. The stub is not shipped;
it is about thirty lines of Python on `http.server`:

1. Run an OpenAI-compatible stub on a loopback port that saves every POST
   body as `req-NNN.json`, answers each chat completion with a streamed
   `OK.`, and answers every GET (`/v1/models`, `/health`) with
   `{"object":"list","data":[]}`. To drive tool calls, have it reply from
   a script of `{tool, args}` steps when the request carries `tools`.
2. Install into a scratch HOME in gateway mode against it, so nothing
   touches the real install:

   ```sh
   s=$(mktemp -d); echo dummy > "$s/key"
   export HOME="$s" XDG_CONFIG_HOME="$s/.config" XDG_DATA_HOME="$s/.local/share" \
     XDG_STATE_HOME="$s/.local/state" XDG_CACHE_HOME="$s/.cache"
   ./install.sh --gateway-url http://127.0.0.1:18999/v1 --api-key-file "$s/key" --no-start
   "$s/.local/bin/opencode-tellico" 0 --no-magic-context run 'Say OK.'
   ```

   Drop `--no-magic-context` to include Magic Context (OpenCode then
   fetches it from npm), and add `--prompt-set full` or `--orchestrate` to
   capture those.
3. In the request that carries `tools` (the first is usually the title,
   on the quiet model), `messages[0].content` is the system message and
   `tools` the schemas. Compare two captures byte for byte to check the
   cache-layout rule: a lead's and a worker's system messages should agree up
   to the end of `<env>` (only up to the core if the identity rewrite is
   missing).

`opencode debug agents` and `opencode debug config`, run in the same
environment, show the resolved agents and config without a model.

**Behaviour.** Size and layout say nothing about whether a prompt works.
Compare graded runs of the same tasks from the same starting code, recording
pass rate, wall time and steps; the gateway's per-request log gives prompt,
cache and generation tokens. `TELLICO_AGENT_TRACE` (see the README) adds
tool timings. A mock test passing is not a measured improvement.
