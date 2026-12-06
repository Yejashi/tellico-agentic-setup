# A frontier lead over local workers

Why `frontier-tellico` is shaped the way it is: what others have measured
when a hosted frontier model directs cheaper or local models, what was
measured here, and what is still open. Researched 2026-11-14.

**Decision, 2026-12-06:** the frontier lead is a full agent, not only a
planner. It reads, edits and runs things itself, and uses the two Qwen
workers as assistants when they make it faster or keep its context clear.
The premise is a stronger agent; frontier savings are a by-product. The
enforced-delegation design described below was replaced after the session
recorded under "Measured here", 2026-12-06.

**Decision, 2026-11-14:** the lead is `frontier-tellico` in OpenCode, on
OpenAI's GPT-6.1 Terra (Sol the alternative) at high reasoning effort,
through a ChatGPT sign-in. Two launchers built first, `claude-tellico` and
`codex-tellico`, ran Claude Code or Codex as the lead and reached the
workers through an MCP bridge; they worked (measurements below) but were
removed. Inside a tool call the workers were invisible -- Codex shows only
"Working", Claude Code one progress line -- and nothing configured for
OpenCode (Magic Context for the workers aside) applied to the lead. Claude
models were dropped because Anthropic allows a subscription only in Claude
Code itself, while OpenAI allows a ChatGPT plan in OpenCode.

## What others found

- **A strong manager over a weak worker can match a strong solo agent for a
  fraction of the strong model's tokens, when it directs.** On 200 SWE-bench
  Lite instances, strong-manager/weak-worker resolved 62% against 60% for the
  strong model alone; weak/weak was 42% against 44% solo. Most of the gain came
  from the manager directing exploration and planning (+11 points), little
  from review alone (+2). <https://arxiv.org/abs/2603.26458> (model identities
  not named in the abstract).
- **Delegation that is merely allowed does not happen, and lead overhead can
  eat the savings.** A head-to-head of Opus solo against Opus leading
  Kimi/Qwen/GLM executors in OpenCode: with delegation optional the lead
  delegated nothing in all 7 variants. When it did delegate, about $11 of lead
  orchestration tokens (3-5 lead turns per dispatch) were the cost nobody
  logged. Mixed runs took longer (30-40 min against 18). Qwen truncated its
  final report in 3 of 9 dispatches. OpenCode's fallback `general` agent quietly
  did the executor's work. The gain shrank as the executor got better on its
  own. <https://akitaonrails.com/en/2026/04/25/llm-benchmarks-vale-a-pena-misturar-2-modelos/>
- **Planner/editor splits work.** Aider's architect/editor mode beats solo
  with a good editor, and a cheap architect with a strong editor reached
  within reach of far costlier models.
  <https://aider.chat/2024/09/26/architect.html>,
  <https://aider.chat/2025/01/24/r1-sonnet.html>
- **The inverted pattern is promising.** Anthropic's advisor strategy has a
  cheap executor consult a strong model at two or three checkpoints. The
  published results are Claude-only. <https://claude.com/blog/the-advisor-strategy>
- **Parallel workers need settled decisions.** Workers that cannot see each
  other's implicit choices produce conflicting work, so shared interfaces are
  decided before dispatch.
  <https://cognition.com/blog/dont-build-multi-agents>.
  Vague briefs duplicate or misread work. A brief needs an objective, an output
  format, tool guidance and boundaries.
  <https://www.anthropic.com/engineering/multi-agent-research-system>
- **Terms.** Anthropic: subscription OAuth is for Claude Code and its own
  apps; signing the unmodified Claude Code in with your own subscription is
  allowed, other harnesses are not.
  <https://code.claude.com/docs/en/legal-and-compliance>. OpenAI went the other
  way: ChatGPT plans can be used in third-party apps, with per-app weekly caps
  (reported September 2026,
  <https://www.developersdigest.tech/blog/sign-in-with-chatgpt-coding-agents-plan-usage-2026>;
  OpenAI's own announcement was not read directly). Codex CLI on your own
  login is fine either way.

## How that shaped this repository

- **The lead could not edit (2026-11-14 to 2026-12-06).** `frontier-tellico`
  denied `edit` and `plugins/frontier-guard` enforced it again at execution
  time, on the evidence that a lead merely allowed to delegate does not. Both
  were removed when the goal changed from savings to a stronger agent; see
  the 2026-12-06 measurements below.
- **Only the two workers can be dispatched.** The OpenCode task permission
  denies `*`, so no fallback agent can do the work on the frontier model.
- **Briefs are contracts.** Both prompts require the same brief contents:
  goal and runnable acceptance, known paths, exact write scope, decided
  interfaces, check/Git ownership, and report format.
- **A report is a claim.** The lead checks the diff and the acceptance
  command itself. If a report is missing, it resumes the worker's session
  rather than redoing the work.
- **Workers execute; the lead judges (2026-12-06).** In one session the lead
  handed a worker an open-ended health check that included "recommend the
  next unit". The worker found a failing test about edge-orientation parity
  in a Rubik's cube solver and spent seven capped 8k-token thinks in a row on
  the theory, about a minute each. So scouting briefs now ask for facts only.
  Root causes that need theory stay with the lead, and every brief carries a
  tool-call budget. A worker that would need such a judgment stops with a
  `## Blocker:` question, and the lead answers by resuming its session.
  Workers think at medium (xhigh before), with a 4,096-token cap on each
  think and 60 steps per task.
- **Overhead stays local.** Titles, compaction and the Magic Context
  historian run on Qwen. That is also why the frontier window is held to 128k.

## Measured here

- 2026-11-14, `claude-tellico -p` (since removed; Sonnet 5.5, subscription), small task in a
  scratch repo: fix `mean()`, add `median()`, add tests.
  - The run took 5 lead turns and 22 s.
  - It dispatched one worker, which needed 4 tool calls and 11 s.
  - Sonnet re-ran the tests itself and they passed.
  - Sonnet used 1,403 output tokens, 123k cache-read and 18.8k cache-write.
  - That would be $0.10 at API prices.

  On a task this small the lead's fixed cost, mostly Claude Code's own system
  prompt re-read each turn, is most of the bill. The savings case is for
  tasks large enough that the workers' reading and editing would have
  dominated.
- 2026-11-14, `codex-tellico exec -m gpt-6.1-terra` (ChatGPT login), the
  same task: 9,583 lead tokens. It sent worker 0 a read-only investigation
  brief, then resumed that session to implement, then checked the diff and
  ran the tests itself, all from Codex's read-only sandbox.
- **Prompt cache.** OpenCode 2.2.5 marks Anthropic requests with the 5-minute
  cache. Neither `settings.cache.ttl` placement in `opencode.json` changed it.
  Claude Code on a subscription caches for an hour by default.

- 2026-12-06, the enforced-delegation design on a real task (continue a
  Rubik's cube web app; Terra lead, workers at medium thinking with a 4,096-
  token cap). In about 25 minutes the lead spent about 3k output tokens and
  the workers about 135k. What worked: fact-only scouting reports in 3-5
  minutes; the lead worked out the solver's orientation bug and the CSS
  rotation mapping itself and briefed the conclusions; it caught a worker's
  false "process killed" report by checking. What did not: the lead could
  not make a small fix itself, and a worker missing four pattern move
  sequences the lead could have named spent about ten minutes brute-forcing
  them (one search used a 12 GB Node heap). Both workers shared one server
  (compute1 was off), so they evicted each other's prompt cache and 40k-token
  prompts were re-read at 350-570 tok/s, making steps of 80-180 s. That
  session led to the 2026-12-06 decision above.

## Open

- **A real comparison.** Run the same few tasks three ways, recording frontier
  input, cache and output tokens, wall time and pass/fail:
  - frontier solo
  - frontier lead over Qwen workers
  - Qwen lead with a frontier advisor

  Until then, the savings are expected, not measured.
- **Hermes.** `delegation.provider` takes one value, so children land on one
  node. Its lead could be OpenAI on a ChatGPT plan through Hermes' Codex
  provider. A `hermes-tellico --frontier` overlay is possible but not built.
- **The advisor inversion.** A Qwen lead that consults the frontier model at
  checkpoints would spend fewer frontier tokens still. It needs a tool on the
  OpenCode side and is not built.
