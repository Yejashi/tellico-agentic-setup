# Thinking levels, variants and loops

Read before changing a variant, a model's `options`, `--think`,
`TELLICO_WORKER_THINK`, the quiet model or the reasoning budget. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

- Thinking level is a model *variant*, not a model or an agent. The four
  variants in `config/opencode.json` (`off`, `low`, `medium`, `xhigh`) are the
  only values the Qwen3.8 template accepts -- it raises `Unexpected reasoning
  effort` on anything else, which is how `high` was ruled out. (The
  Qwen3.6-35B-A3B served briefly on 2026-10-09 read only `enable_thinking`,
  so the levels collapsed to on/off there; they are graded again.) Each carries
  `chat_template_kwargs`, the channel proven to reach the template; a
  top-level `reasoning_effort` works against llama.cpp directly but is not
  what OpenCode forwards. The leads declare `variant: medium` in
  `config/opencode.json`, so that is the default without relying on the
  cluster's `--reasoning-effort medium` server flag. The workers think at
  xhigh (the user's choice, 2026-11-14) and deliberately declare **no**
  installed variant. Measured on 2.5.0 (recording endpoints, 2026-12-15):
  an installed agent variant is applied when that agent's session opens and
  outranks the per-launch provider `extraBody`; a per-launch agent
  `variant` is dropped *unless the same entry also names the agent's
  `model`*, and then it wins. So `--think` writes `{ model, variant }` for
  the four primaries, and the workers' level (default xhigh,
  `TELLICO_WORKER_THINK`, or `--think`) travels only in the per-launch
  worker-provider `extraBody`, which an installed worker variant would
  outrank and pin. `opencode run` gets `--model <provider>/<model>#<level>`:
  a `--model` without `#variant` drops the agent's variant, so a plain run
  reached the server with no level at all. A `run --agent tellico-worker-N`
  gets `--model tellico-N-worker/<model>#<level>`, which also keeps it on the
  worker provider and its `X-Tellico-Role: worker` header. OpenCode also
  remembers a variant picked per model (state `model.json`), and that wins
  too. Narrower scopes override in order: `--think` per launch, the
  `/think-*` commands per request, and OpenCode's own `variant.cycle`
  (`ctrl+t`) and `variant.list` (command palette) change the session's --
  which is the lead's only, because a worker's level comes from its provider
  at dispatch.
  **Only `extraBody` is sent.** OpenCode 2 turns any other key in a model's
  `options` or a variant into an AI SDK setting, which the openai-compatible
  route never sends; only an `extraBody` key becomes request JSON (confirmed
  with a logging proxy on 2.0.26). So every model `options` and every variant
  in `config/opencode.json` holds `extraBody` and nothing else (a test
  enforces it). Agent-level `temperature` and `top_p` are native agent
  fields and stay. Two more facts shape the rest: a session's variant is
  applied to every request in it, and a per-launch config can *add* a key to
  a model's `extraBody` but not replace one; nested objects merge key by key
  (both measured on 2.0.26). Hence: the model-level `chat_template_kwargs`
  holds only `preserve_thinking`, never `enable_thinking` or
  `reasoning_effort` (the server default, medium, applies), `--think` adds
  those per launch, a session variant (`ctrl+t`, `/think-*`, the VS Code
  picker) still wins over that, and the overhead agents (title, summary,
  compaction, `small_model`) run on a `qwen3.8-27b-gsq-iq3s-quiet` twin with
  thinking hard-off and **no variants**. That twin is the whole mechanism --
  there is no plugin for it -- and it must keep having no variants: 2.5.0
  asks for effort `low` on small-model calls and maps it to a model's own
  `low` variant when one exists, which turns thinking on. Title and
  compaction requests were measured on it on 2.5.0 (`enable_thinking: false`,
  `stop: ["</think>"]`); summary was not exercised. Each fact has a test in
  `tests/launcher.test.mjs`. The server also defaults `--temp 0.6`
  (qwen38-cluster 03a9d46), so sampling holds for any client.
  **No-thinking replies stop at `</think>`.** With thinking off this model
  sometimes writes its answer, then a `</think>` it never opened, then the
  answer again -- 4 of ~70 replays of a captured OpenCode request on
  2026-10-13 -- and once leaked a raw tool call into the text. The template
  renders the empty think block correctly; this is the model. So the `off`
  variant, the quiet model and `--think off` send `stop: ["</think>"]` (0 of
  40 replays malformed with it), and the thinking variants send `stop: []`
  to clear a launch-level stop, because there `</think>` is the real end of
  reasoning. A rarer plain early stop mid-word (one glacier essay, 630
  tokens, finish `stop`, no client disconnect in the server log) is not
  explained by this and was not reproduced in ~110 direct replays.
- **Thinking loops are bounded at the request.** Measured 2026-10-14: the
  Qwen template keeps *every* earlier turn's thinking by default
  (`preserve_thinking`; llama-server says so at startup) and OpenCode sends
  each step's `reasoning_content` back, so all past thinking -- a stopped
  15k-character loop included -- stayed in the prompt and the model copied
  it; loops grew more frequent through a session. Every request now sends
  `chat_template_kwargs.preserve_thinking: false` (earlier turns' thinking
  dropped; the current turn's tool steps keep theirs, checked with
  `/apply-template`) and the work model sends `reasoning_budget_tokens: 8192`
  with a `reasoning_budget_message`, after which the server ends the think
  and the model acts (10/10 forced endings still made the correct edit; p99
  of real steps is ~10k chars, the rest were loops). Field names are from the
  server source; `reasoning_budget` is silently ignored. Verified through a
  real 2.0.26 server for the plain launch, `--think`, session variants and
  the quiet model, and through the gateway. The server sets the same
  defaults (qwen38-cluster `d55b563`, live from job 16171): `serve-node`
  passes `--chat-template-kwargs '{"preserve_thinking": false}'`,
  `--reasoning-budget 8192` and the message, so pi, Crush and raw-API users
  are covered too; request kwargs merge over the server's key by key. Its
  startup warning that reasoning is preserved checks the `preserve_reasoning`
  key and is wrong here -- verify with `/apply-template`, not the log.
