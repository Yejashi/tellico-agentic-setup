# The context coupling, in full

Read before changing `limit.*`, `compaction.reserved`, the model display
names or anything in the cluster's `service.env`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

## The coupling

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
with it. OpenCode decides when to compact as
`limit.input ? limit.input - reserved : context - min(limit.output, 32000)`
(read from an earlier 2.x build; not re-verified on 2.5.0, and it matters only
with `--no-magic-context`, since Magic Context turns native compaction off).
With `limit.input` absent, `reserved` is read and then thrown away, and the
buffer is silently whatever `limit.output` happens to be -- so lowering
`limit.output` to bound a runaway would *raise* the compaction threshold and
start producing requests the server hard-rejects. With it set, the buffer is
`reserved` and nothing else: 40,000 today, which is the 32,000-token output
allowance plus slack for one more turn's tool results. Compaction must fire
early enough that its own request fits as well, because it renders the whole
head of the conversation -- reasoning blocks included, which is most of it --
into a single prompt.

Those cluster-side values live in `/data/gclab/qwen38/service.env`, outside both
repos. Changing the model, slot count, micro-batch or speculative decoding there
changes what fits, which changes this repo. The model id (`qwen3.8-27b-gsq-iq3s`) is
the cluster's `QWEN38_MODEL_ALIAS` and appears in `config/opencode.json`,
`bin/opencode-tellico`, `bin/tellico-look`, `lib/checks.sh`,
`config/magic-context.jsonc` and the gateway defaults; a model swap touches
all of them.

## The gateway

- `TELLICO_GATEWAY_CONTEXT` is derived from `config/opencode.json` at install
  time, so it is bound by the same context coupling described in `AGENTS.md`. A change
  to the cluster's per-slot context means rerunning the gateway installer too.
