# Tellico API gateway

The second way in. Instead of installing this repository, holding an SSH key on
Tellico and running a tunnel, a user gets a URL and their own API key:

```bash
curl https://tellico-llm-tunnel.asc200035.projects.jetstream-cloud.org/v1/chat/completions \
  -H "Authorization: Bearer sk-tellico-..." \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen3.8-27b-gsq-iq3s","messages":[{"role":"user","content":"hello"}]}'
```

It is one process on **one** host you control. That host still runs
`tellico-qwen-tunnel` exactly as before; the gateway reuses its forwards and
its cluster key, and never restarts it.

```
5 users ──HTTPS + per-user key──► gateway host
                                    │  tellico-gateway: keys, admission, routing
                                    │  tellico-qwen-tunnel: ssh -L 18080/18081
                                    ▼
                           tellico-compute0/1:8000
```

## Why it is not on the cluster

Tellico's login and compute nodes are ppc64le on RHEL 7.6 with `go1.18`, no
root, no user systemd and no lingering, and the login node is a public IP
behind a firewall nobody here can edit. Tailscale and cloudflared ship no
ppc64le builds and need a newer Go, nothing started on a login node survives
logout, and opening an inbound port would need an administrator *and* would
expose the endpoint to the whole internet rather than to five people.

So the exposure lives on your host, where the arch is ordinary and the
decisions are yours. Nothing about the cluster side changes.

## Host requirements

- `python3` (3.8+), `curl`, `awk`. The gateway is standard library only, so
  there is no virtualenv and nothing to keep upgraded.
- The client side of this repository already installed and its tunnel up:
  `./install.sh`, then `tellico-qwen-tunnel status`.
- Always on. A laptop that sleeps makes the endpoint flap for everyone.
- systemd user manager, for the unit and auto-restart. Without one the gateway
  still runs via `tellico-gateway run` under your own supervisor.

## Install

```bash
./gateway/install-gateway.sh
```

Idempotent, and safe to rerun after `git pull`. It never touches the SSH
tunnel, so a live `opencode-tellico` session keeps working while it runs.

```text
--bind ADDR        address to listen on (default: 127.0.0.1)
--port PORT        port to listen on (default: 4000)
--max-inflight N   cluster slots the gateway may hold at once (default: 3)
--no-start         install files only
```

Leave `--bind` at `127.0.0.1`. Funnel and Caddy both connect over loopback,
and binding wider puts an unencrypted endpoint on your LAN.

## Hand out a key

```bash
tellico-gateway add-user alice          # default: 1 request at a time
tellico-gateway add-user bob 2          # let bob hold two slots
tellico-gateway set-limit alice 2       # resize, keeping their key
tellico-gateway list-users
tellico-gateway revoke alice
```

Use `set-limit` rather than revoke-and-re-add to change someone's concurrency.
Rotating a key makes the operator redistribute a credential to fix their own
sizing decision.

Give anyone running `opencode-tellico` at least **2**: one session issues
several requests at a time, so a one-slot key makes it queue against itself.

The key is printed once and never stored: the keys file keeps only a SHA-256
hash, so a copy of it cannot be replayed against the gateway. Add and revoke
take effect within a second, with no restart — the gateway reloads the file
when its mtime changes.

Give users [CLIENTS.md](CLIENTS.md); it is written to be forwarded as-is.

## Publish it

```bash
tellico-gateway expose      # Tailscale Funnel: real TLS, no open ports, free
tellico-gateway url         # the base URL to send people
tellico-gateway unexpose
```

Funnel needs two one-time settings in the tailnet admin console, which
`expose` prints if they are missing: **DNS → HTTPS Certificates → Enable**, and
the **`funnel` node attribute** for this host in Access controls.

Prefer a custom domain, or need the endpoint to outlive your tailnet? Put the
whole thing on a small VPS and use
[caddy/Caddyfile.example](caddy/Caddyfile.example) instead; the VPS holds the
SSH tunnel itself and the design is otherwise identical.

## Operate it

```bash
tellico-gateway status     # service, both nodes, in-flight, public URL, users
tellico-gateway doctor     # python, cluster key, tunnel, keys, service, funnel
tellico-gateway monitor    # live usage and load
tellico-gateway set-limit NAME N   # resize a user, keeping their key
tellico-gateway logs       # one line per request
tellico-gateway restart
```

One request, one line, no keys:

```text
user=alice model=qwen3.8-27b-gsq-iq3s node=node0 status=200 queued=1.0s dur=0.9s stream=0 in=19 out=12
```

`queued` is the time spent waiting for a slot. If it is routinely seconds,
the cluster is the bottleneck, not the gateway. Later fields follow `out=`
(llama.cpp's timings, then `class=`, `sid=` -- the first 8 hex digits of the
stream id's SHA-256, never the id -- and `slot=`, the `id_slot` sent, `-` for
none).

## Watching usage and load

```bash
tellico-gateway monitor                  # live, refreshes every 2s
tellico-gateway monitor --once           # one snapshot, for a script
tellico-gateway monitor --window 1h      # widen the per-user history
```

```text
Tellico models   15:21:28   window 15min

  CLUSTER    4 of 4 slots busy  ##########   job 15991, 6:25:23 left
             2 request(s) queued inside the servers
    node0    2/2 busy   gen  39.0 tok/s   prompt 177.5 tok/s   ctx 48% (47.2k)
    node1    2/2 busy   gen  41.1 tok/s   prompt 179.1 tok/s   ctx 12% (11.8k)

  GATEWAY    2 in flight of 3   2 user(s) active now

  USER             NOW    REQ MED WAIT P95 WAIT   TOK OUT   ERRS
  dana               2     41     0.4s     9.8s    18,204      2
  chandler           -      4     0.0s     6.9s       440      0

  DIRECT     1 slot(s) in use by session(s) not going through the gateway

  STRESS     servers are queueing (2 deferred); every slot busy
             node0 spec 46%   cache 91%   node1 spec 47%   cache 90%
```

It reads three sources, because none of them sees everything:

- **each server's `/metrics` and `/slots`**, which is ground truth for load and
  counts work the gateway never saw;
- **the gateway's state file** in `$XDG_RUNTIME_DIR/tellico-gateway/state.json`,
  for exact per-user concurrency now. A file rather than an HTTP route because
  the gateway's port is published to the internet and this carries user names;
- **the gateway's journal**, for per-user history, queue waits and rejections.

Whatever is missing is omitted rather than guessed, so it still works on a host
with the tunnel but no gateway.

Two lines are worth understanding. **DIRECT** is server-side busy slots minus
the gateway's own in-flight count: load from someone on an SSH tunnel, usually
you. **STRESS** is the summary to act on -- `queued inside the servers` means
llama.cpp itself is deferring work, which is the real saturation signal, while
a high `P95 WAIT` for one user usually just means their key's concurrency cap
is too low rather than that the cluster is full.

`ctx` is the share of a slot's 131,072-token window the live sequence occupies,
prompt plus everything generated so far. `spec` is speculative-decoding
acceptance and `cache` the prompt-cache hit rate: both are efficiency, not
load, so they stay dim.

The `job ... left` figure comes from `squeue` over SSH, refreshed once a
minute, and is simply absent on a host with no cluster account.

## Smooth streaming

While one request is generating, another request's prompt is read on the same
node in 1024-token chunks (`QWEN38_UBATCH` on the cluster), and each chunk
pauses every other stream there for about 0.6 s (1 s at 2048); speculative
decoding also emits tokens in bursts of several. Read directly, that is text
that stops dead and then jumps. So the gateway plays
streamed tokens out at an even rate behind a `TELLICO_GATEWAY_SMOOTH_MS` (1 s)
buffer: the first token arrives that much later, and stalls shorter than the
buffer are not seen at all. Measured on 2026-10-13 against a 30k-token prompt
landing mid-stream at ub 2048, the reader saw three 1.0 s freezes in 12 s
without it and none longer than 28 ms with it; at ub 1024 the raw freezes are
0.58 s, twice as often.

It applies only where someone is reading. Requests of any class but
`interactive` (so those marked `X-Tellico-Role: worker`) pass straight through, a client can opt out with
`X-Tellico-Smooth: 0`, and the first tool-call delta flushes the buffer and
switches the rest of the stream to pass-through, so an agent's turn still ends
when the server's does.

## Concurrency is the real limit

Tellico has **four slots cluster-wide** (2 nodes x 2). That, not the
transport, is what users will notice: each extra request on a node slows the
others (72-86 tok/s alone on code, 52-70 each at two).

`--max-inflight 3` is therefore the installer's default: the gateway holds at
most three slots, leaving one for a direct `opencode-tellico` session so your
own lead agent is never stuck behind a stranger's long completion. With
`TELLICO_GATEWAY_MAX_INFLIGHT` unset altogether, the gateway holds every slot
it knows of, nodes x `TELLICO_GATEWAY_SLOTS` -- right for a node it has to
itself, such as one two-slot server.

### Classes and fairness

Each request has a class, from `X-Tellico-Class`:

| Class | For | Default for |
|---|---|---|
| `interactive` | a person waiting at a prompt | requests with no class or role header |
| `worker` | an agent's background worker | `X-Tellico-Role: worker` |
| `batch` | bulk work nobody is watching | -- |
| `prefetch` | speculative work that may never be used | -- |

Waiting requests are admitted in that order. Within a class the user with the
fewest requests in flight goes first, then arrival order, so when several
people wait, one already holding a slot is served after those holding none. A
request that cannot start for a reason of its own -- its key's limit, or no
node it may use -- does not hold up those behind it. With three or more
gateway slots, every class but `interactive` together never holds every slot,
so a person arriving later is not stuck behind background work. Separately,
from two slots up, `batch` and `prefetch` together never hold every slot: on a
two-slot node two workers may run at once, but bulk work leaves one free. With
a single slot there is nothing to reserve. An unknown class counts as
if the header were absent. `opencode-tellico` sends `X-Tellico-Role: worker`
for its worker agents. Per user the default is one request at a time, which
keeps any single caller from occupying the whole gateway budget.

### Soft slot affinity

Each llama-server runs `TELLICO_GATEWAY_SLOTS` (2) slots, and a slot keeps the
prompt it last read; another slot can restore it from the server's RAM cache
only once the first has moved on. A client whose requests share a long prefix
-- a corpus asked several questions -- sends `X-Tellico-Stream: <id>` on each,
and on `/v1/chat/completions` and `/v1/completions` the gateway adds
`id_slot` to the body: the slot that stream used last if it is free, else
another free slot (the one handed out longest ago), on the stream's last node
when it can. Free means by the gateway's own count of what it has in flight.
When it cannot be sure -- a request without a stream is on that node, on a slot
llama-server picked, or the node is full -- it sets nothing and llama-server
chooses as before. A body that already has `id_slot` is never changed.
The last 1,000 streams are remembered. Tunnel users are invisible to the
gateway, so on a node they share this is a hint, not a guarantee.

### Status

`GET /v1/tellico/status` (also `/tellico/status`, which on a host that runs
the relay belongs to the relay unless Caddy routes it here) takes a user key
and returns counts only:

```json
{"slots": 3, "inflight": 2,
 "queued": {"interactive": 0, "worker": 1, "batch": 0, "prefetch": 0},
 "est_wait_s": 12.5, "you": {"inflight": 1, "queued": 0}}
```

`slots` is the gateway's cap (`MAX_INFLIGHT`). `est_wait_s` is the median
duration of the last 50 completed requests times the queue ahead of a new
interactive request, over `slots`; with no slot free the new request counts
itself as ahead too, and before any request has completed it is 0. No other
user's name or key is ever in it.

A caller that cannot get a slot within `TELLICO_GATEWAY_QUEUE_TIMEOUT`
(120s) gets `429` with `Retry-After`. When no node is reachable at all, it
waits up to `TELLICO_GATEWAY_OUTAGE_WAIT` (90s) for one to come back, then
gets `503` naming the allocation.

## Walltime handovers

The cluster runs one Slurm job per node, started half a walltime apart, and
each job queues its own successor (qwen38-cluster, `QWEN38_ROLLING`). A
24-hour limit therefore takes down one node at a time, for the 30-60 s Slurm
needs to start the next job, and the gateway hides that:

- **Draining.** Every minute the gateway asks Slurm, over ssh to
  `TELLICO_GATEWAY_SLURM_SSH`, how long each node's job has left. In a node's
  last `TELLICO_GATEWAY_DRAIN_SECONDS` (10 min) it gets no new request while
  the other node is up, so requests already running finish before the cut.
- **Pins fall back.** A request pinned to a node (`-node1` model, `/v1/node1`
  URL) goes to the other node while its own is down or draining, instead of
  failing. The pin is only for prompt-cache affinity.
- **Short outages are waited out**, as above.

A request still running at the walltime is cut; the client sees an error and
its retry lands on the other node. Tunnel users who talk to a node's port
directly get none of this.

## Models

| Model id | Routes to |
|---|---|
| `qwen3.8-27b-gsq-iq3s` | either node, whichever has fewer requests in flight |
| `qwen3.8-27b-gsq-iq3s-node0` | `tellico-compute0` only |
| `qwen3.8-27b-gsq-iq3s-node1` | `tellico-compute1` only |

Earlier models' ids (`qwen3.6-35b-a3b`, `qwen3.8-27b`, and their `-node0`/`-node1` forms) are kept as
aliases by `TELLICO_GATEWAY_MODEL_ALIASES`, so clients configured before the
swap keep working.

Use the pooled name unless the caller is driving both nodes itself, the way
`opencode-tellico`'s lead and workers do.

A node can also be pinned by base URL instead of by model name:

| Base URL | Routes to |
|---|---|
| `https://HOST/v1` | either node |
| `https://HOST/v1/node0` | `tellico-compute0` only |
| `https://HOST/v1/node1` | `tellico-compute1` only |

Both paths serve the same model id, which is what a client with one base URL
per provider needs. If a URL and a model name disagree, the request is
refused rather than quietly sent somewhere.

### Vision

Since 2026-11-03 the cluster servers load the Qwen3.8-27B vision projector and
take images themselves (a 1920x1080 screenshot answers in about 3 s through the
gateway), so this is optional. `TELLICO_GATEWAY_VISION` adds one separate image
model that runs on the gateway host itself, as `name=host:port`. The Jetstream
host ran Qwen3-VL-8B on CPU this way (`tellico-vision.service`) until
2026-11-14, when it was retired: it held 12 GB of that host's memory for a
model the cluster now outperforms. Its id, `qwen3-vl-8b`, is now one of the
default `TELLICO_GATEWAY_MODEL_ALIASES`, so a client still asking for it gets
the cluster model. To run a separate one again:

```sh
TELLICO_GATEWAY_VISION="qwen3-vl-8b=127.0.0.1:18190"
```

| Model id | Routes to |
|---|---|
| `qwen3-vl-8b` | the vision server on this host, one request at a time |

It is served only at `/v1/chat/completions`, takes none of the cluster slots,
and is never sent the cluster key. Requests for it queue here for up to
`TELLICO_GATEWAY_VISION_QUEUE_TIMEOUT` seconds and then get a `429`. Measured
2026-10-30 on a 1200x800 screenshot: 45 s for a one-sentence answer, 109 s for
a full description, 3 s for a second question about the same image.
`bin/tellico-look` asks the cluster model by default; `TELLICO_VISION_MODEL`
points it at a separate one.

## Giving someone the full OpenCode setup

A gateway key is enough to run `opencode-tellico` itself -- the dual-node lead
with both node-pinned workers -- with no SSH and no cluster account. Send the
person the repository, the base URL and their key; they run:

```bash
./install.sh --gateway      # or just ./install.sh and pick "API key"
opencode-tellico 0
```

They never type the URL: `config/gateway-url` in the repository holds it, and
that is the one file to edit if your gateway moves or you run your own. A
`--gateway-url` flag or `TELLICO_GATEWAY_URL` still overrides it per run.

That is why the node paths above exist. The installer points provider
`tellico-0` at `/v1/node0` and `tellico-1` at `/v1/node1`, so the agents,
model ids and per-slot context are identical to a tunnel-mode device and
nothing else in the config changes.

Such a session opens several requests at once (lead, title, summary,
compaction, workers), so give an opencode user more than one slot or they will
serialize against themselves:

```bash
tellico-gateway add-user dana 3
```

With `--max-inflight 3`, one user at 3 can saturate the gateway's whole
budget. That is a deliberate trade: an agentic session wants parallelism, a
scripted caller does not.

## Settings

`~/.config/tellico-gateway/gateway.env`, written by the installer. Edit, then
`tellico-gateway restart`.

| Variable | Default | Meaning |
|---|---|---|
| `TELLICO_GATEWAY_BIND` | `127.0.0.1` | Listen address |
| `TELLICO_GATEWAY_PORT` | `4000` | Listen port |
| `TELLICO_GATEWAY_NODES` | both tunnel ports | `label=host:port` per node |
| `TELLICO_GATEWAY_MAX_INFLIGHT` | installer: `3`; unset: nodes x slots | Cluster slots the gateway may hold |
| `TELLICO_GATEWAY_SLOTS` | `2` | Slots per node (llama-server `--parallel`), for slot affinity and the unset `MAX_INFLIGHT` |
| `TELLICO_GATEWAY_DEFAULT_MAX_PARALLEL` | `1` | Per-user default, overridden per key |
| `TELLICO_GATEWAY_QUEUE_TIMEOUT` | `120` | Seconds to wait for a slot before `429` |
| `TELLICO_GATEWAY_REQUEST_TIMEOUT` | `3600` | Upstream timeout, for long generations |
| `TELLICO_GATEWAY_SMOOTH_MS` | `1000` | Streaming playout buffer; `0` passes tokens straight through |
| `TELLICO_GATEWAY_MODEL` | `qwen3.8-27b-gsq-iq3s` | Base model id |
| `TELLICO_GATEWAY_MODEL_ALIASES` | `qwen3.6-35b-a3b qwen3.8-27b` | Old ids that still route to it, space-separated |
| `TELLICO_GATEWAY_CONTEXT` | from `opencode.json` | Context advertised on `/v1/models` |
| `TELLICO_GATEWAY_MULTIMODAL` | `1` | `1` lists the cluster models with `"multimodal"` capability on `/v1/models`; `0` once the servers stop loading a vision projector |
| `TELLICO_GATEWAY_VISION` | empty | `name=host:port` of a separate vision model on this host; empty for none |
| `TELLICO_GATEWAY_VISION_CONTEXT` | `8192` | Its context, advertised on `/v1/models` |
| `TELLICO_GATEWAY_VISION_PARALLEL` | `1` | Requests sent to it at once |
| `TELLICO_GATEWAY_VISION_QUEUE_TIMEOUT` | `300` | Seconds a request waits for it before `429` |
| `TELLICO_GATEWAY_PIN_FALLBACK` | `1` | Pinned requests use the other node while theirs is down or draining; `0` is strict |
| `TELLICO_GATEWAY_OUTAGE_WAIT` | `90` | Seconds a request waits for any node to come back before `503` |
| `TELLICO_GATEWAY_SLURM_SSH` | the tunnel's ssh host | Where to run `squeue` for draining; empty turns draining off |
| `TELLICO_GATEWAY_SLURM_USER` / `_JOB` | `bbogale` / `qwen38-api` | Whose service jobs to read |
| `TELLICO_GATEWAY_NODE_HOSTS` | `node0=tellico-compute0 node1=tellico-compute1` | Gateway labels to Slurm node names |
| `TELLICO_GATEWAY_DRAIN_SECONDS` | `600` | A node this close to its walltime takes no new requests |

`TELLICO_GATEWAY_CONTEXT` is read from `config/opencode.json` at install time,
so it follows the per-slot context coupling described in `AGENTS.md`. When the
cluster's `QWEN38_CTX` or `QWEN38_SLOTS` changes, rerun the installer.

## Security model

- The cluster API key never leaves the gateway host. Users hold only their own
  key, so today's situation — every user holding the shared service key — ends
  for anyone who comes in this way.
- User keys are stored as SHA-256 hashes, compared in constant time.
- Revocation and attribution are per user, which the shared key cannot do.
- The gateway binds loopback; TLS is Funnel's or Caddy's job.
- `gateway.env` holds no secrets. The keys file and the cluster key are 0600.
- Funnel makes the endpoint reachable by the entire internet, where only a
  valid key keeps strangers out. Mint one key per person, never one shared key,
  and watch `tellico-gateway logs` for 401s after you publish.
- Fronting ICL compute with a public endpoint is worth clearing with whoever
  administers Tellico. This design keeps the exposed surface on your host
  rather than theirs, which should make that an easy conversation.

## If you later want a dashboard

LiteLLM is the natural upgrade: spend tracking, budgets, a UI. Its virtual
keys need a Postgres database, which is a lot of moving parts for five users
and cannot express "leave one slot for opencode", so it is not the starting
point. The wire protocol here is plain OpenAI `/v1`, so swapping later costs
your users nothing but a base URL.
