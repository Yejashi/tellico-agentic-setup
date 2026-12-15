# The gateway, monitor and dashboard

Read before changing anything under `gateway/` or `dashboard/`. Moved out of `AGENTS.md` on 2026-12-15 so that it is not sent with every
request; `AGENTS.md` keeps the rules in short.

`gateway/tellico_gateway.py` is standard library only. Adding a dependency to
it means a virtualenv on every gateway host, so do not. It never runs on the
cluster, which is ppc64le on RHEL 7.6, so normal x86 Python is fine there.

- `gateway/` is the second, independent way in: an OpenAI-compatible endpoint
  with per-user keys, for users who have no cluster account. It sits *on top
  of* the client install on one host, reading `~/.config/tellico-qwen/api-key`
  and the tunnel's loopback ports. It must never start, stop or restart the
  tunnel — `tellico-qwen-tunnel` still owns that, and a live session depends
  on it.
- The gateway's job is admission control, not throughput. The cluster has
  four slots (2 per node), so `TELLICO_GATEWAY_MAX_INFLIGHT` defaults to 3
  to leave one for a direct `opencode-tellico` lead. Within that, leads go
  first: a request carrying `X-Tellico-Role: worker` waits while any lead is
  queued, and workers together never hold every slot. The client sets that
  header through the `tellico-0-worker` / `tellico-1-worker` providers, which
  only the worker agents use; anything unlabelled counts as a lead. This
  ordering exists only in the gateway -- tunnel-mode sessions reach
  llama-server directly, which serves strictly first come, first served. Raising it does not add
  capacity; it only moves the queue. `TELLICO_GATEWAY_MODEL_ALIASES` keeps
  old model ids (`qwen3.8-27b`) routing to the current model so gateway users
  configured before a swap do not start getting 404s.
  Streamed lead requests are paced through `SmoothStream` behind a
  `TELLICO_GATEWAY_SMOOTH_MS` buffer (1 s), because a prompt chunk on the
  same node stalls every other stream there; workers, `X-Tellico-Smooth: 0`
  and anything after the first tool-call delta pass straight through.
- `gateway/tellico_monitor.py` is read-only and reports from three sources:
  each server's `/metrics` and `/slots` (ground truth, includes tunnel users),
  the gateway's runtime state file (exact per-user concurrency), and the
  gateway's journal (history). Per-user data is deliberately not on an HTTP
  route: the gateway's port is published to the internet. It must degrade to
  whatever is available rather than require the gateway.
- The gateway logs each request with llama.cpp's own closing `timings`
  (tokens read, reused from cache and generated, prompt and generation ms,
  draft acceptance, finish reason, client gone), read from a 16 KiB tail of
  the stream, so streamed requests are metered too. New fields go *after*
  `out=`: `tellico_monitor` and the dashboard parse the leading ones.
- `dashboard/` keeps 30 days of node samples and gateway requests in SQLite
  on the gateway host, capped at 200 MB because that disk is ~20 GB. It has
  no access control and refuses any bind but loopback; Caddy publishes it
  at `/monitor/` behind `basicauth` (`/etc/caddy/monitor-users`), and it is
  also reachable over ssh.
- `TELLICO_GATEWAY_CONTEXT` is derived from `config/opencode.json` at install
  time, so it is bound by the same context coupling described in `AGENTS.md`. A change
  to the cluster's per-slot context means rerunning the gateway installer too.
