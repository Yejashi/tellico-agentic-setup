#!/usr/bin/env python3
"""OpenAI-compatible front door for the two Tellico Qwen servers.

Runs on a host that already has tellico-qwen-tunnel up, so both cluster
endpoints answer on 127.0.0.1. It holds per-user API keys, caps how much of
the cluster's small concurrency budget it is allowed to consume, spreads
requests across the two nodes, and says plainly when the Slurm allocation
has gone away.

Standard library only, on purpose: a gateway host should need nothing but
python3. See gateway/README.md for the operator view.
"""

import hashlib
import hmac
import http.client
import json
import os
import re
import socket
import statistics
import subprocess
import sys
import threading
import time
from collections import OrderedDict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONFIG_HOME = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")


def _env(name, default):
    value = os.environ.get(name, "").strip()
    return value if value else default


def _env_int(name, default):
    try:
        return int(_env(name, str(default)))
    except ValueError:
        return default


BIND = _env("TELLICO_GATEWAY_BIND", "127.0.0.1")
PORT = _env_int("TELLICO_GATEWAY_PORT", 4000)
KEYS_FILE = os.path.expanduser(
    _env("TELLICO_GATEWAY_KEYS", os.path.join(CONFIG_HOME, "tellico-gateway/keys"))
)
UPSTREAM_KEY_FILE = os.path.expanduser(
    _env(
        "TELLICO_GATEWAY_UPSTREAM_KEY",
        os.path.join(CONFIG_HOME, "tellico-qwen/api-key"),
    )
)

# Parallel slots each node's llama-server runs (its --parallel), for the
# gateway's own slot accounting and soft slot affinity (see Pool).
SLOTS = max(1, _env_int("TELLICO_GATEWAY_SLOTS", 2))
DEFAULT_MAX_PARALLEL = _env_int("TELLICO_GATEWAY_DEFAULT_MAX_PARALLEL", 1)
QUEUE_TIMEOUT = _env_int("TELLICO_GATEWAY_QUEUE_TIMEOUT", 120)
REQUEST_TIMEOUT = _env_int("TELLICO_GATEWAY_REQUEST_TIMEOUT", 3600)
MAX_BODY = _env_int("TELLICO_GATEWAY_MAX_BODY", 32 * 1024 * 1024)
HEALTH_INTERVAL = _env_int("TELLICO_GATEWAY_HEALTH_INTERVAL", 10)
# Streamed tokens are held back this long and played out at an even rate, so
# the ~1 s decode stall a prompt chunk on the same node causes, and the bursts
# speculative decoding emits, do not reach a reader as stop-and-go text. 0
# passes chunks straight through. See SmoothStream.
SMOOTH_MS = _env_int("TELLICO_GATEWAY_SMOOTH_MS", 1000)

# A node whose server is down, or about to go, is no reason to fail a request
# another node can serve. Pinning (node0/node1 in the model name or the URL)
# is for prompt-cache affinity, so a pinned request goes to the other node
# rather than nowhere. 0 makes pins strict again.
PIN_FALLBACK = _env_int("TELLICO_GATEWAY_PIN_FALLBACK", 1)
# With no node up at all, hold a request this long for one to come back
# before answering 503: a Slurm handover or a supervised restart takes well
# under a minute.
OUTAGE_WAIT = _env_int("TELLICO_GATEWAY_OUTAGE_WAIT", 90)
# Walltime draining. Every DRAIN_EVERY seconds the gateway asks Slurm, over
# ssh, how long each node's service job has left; in its last DRAIN_SECONDS a
# node takes no new request while another can, so requests already running
# finish instead of being cut off at the walltime. Empty SLURM_SSH turns it
# off. NODE_HOSTS maps the labels above to Slurm node names.
SLURM_SSH = _env("TELLICO_GATEWAY_SLURM_SSH", "")
SLURM_USER = _env("TELLICO_GATEWAY_SLURM_USER", "bbogale")
SLURM_JOB = _env("TELLICO_GATEWAY_SLURM_JOB", "qwen38-api")
DRAIN_SECONDS = _env_int("TELLICO_GATEWAY_DRAIN_SECONDS", 600)
DRAIN_EVERY = _env_int("TELLICO_GATEWAY_DRAIN_EVERY", 60)

MODEL = _env("TELLICO_GATEWAY_MODEL", "qwen3.8-27b-gsq-iq3s")
# Earlier model ids that still route to MODEL, so a client configured before a
# model swap keeps working instead of getting a 404. Space-separated.
# qwen3-vl-8b was the CPU vision model retired from the Jetstream host on
# 2026-11-14; MODEL reads images itself, so that name now goes to it.
MODEL_ALIASES = _env("TELLICO_GATEWAY_MODEL_ALIASES", "qwen3.6-35b-a3b qwen3.8-27b qwen3-vl-8b").split()

# Live state for tellico-gateway monitor. A file rather than an HTTP endpoint
# because the port is published to the internet and this carries user names.
RUNTIME_DIR = os.path.expanduser(
    _env(
        "TELLICO_GATEWAY_RUNTIME",
        os.path.join(
            os.environ.get("XDG_RUNTIME_DIR") or os.path.expanduser("~/.cache"),
            "tellico-gateway",
        ),
    )
)
STATE_PATH = os.path.join(RUNTIME_DIR, "state.json")
CONTEXT = _env_int("TELLICO_GATEWAY_CONTEXT", 131072)

# A vision model beside the cluster ones: "name=host:port", or empty for none.
# The cluster servers take images themselves since 2026-11-03 (vision
# projector); this one is the older separate path (bin/tellico-look). It runs on this host
# rather than on Tellico, so it is reached directly, takes none of the cluster
# slots, and is never sent the cluster key. llama.cpp serves it one request at
# a time, so requests for it queue here, behind VISION_QUEUE_TIMEOUT.
VISION = _env("TELLICO_GATEWAY_VISION", "")
# Whether the cluster models take images. They do since 2026-11-03 (both
# servers load the Qwen3.8-27B vision projector); /v1/models says so the way
# llama.cpp does, with "multimodal" in capabilities, which some clients check
# before they will attach an image. Set to 0 if the servers drop the projector.
MULTIMODAL = _env("TELLICO_GATEWAY_MULTIMODAL", "1") == "1"
VISION_CONTEXT = _env_int("TELLICO_GATEWAY_VISION_CONTEXT", 8192)
VISION_PARALLEL = _env_int("TELLICO_GATEWAY_VISION_PARALLEL", 1)
VISION_QUEUE_TIMEOUT = _env_int("TELLICO_GATEWAY_VISION_QUEUE_TIMEOUT", 300)

# /v1/responses is what Codex speaks: its wire_api accepts only "responses",
# and llama.cpp implements that endpoint.
PROXY_PATHS = (
    "/v1/chat/completions",
    "/v1/completions",
    "/v1/embeddings",
    "/v1/responses",
)
# Where llama-server reads id_slot, so where soft slot affinity applies.
SLOT_PATHS = ("/v1/chat/completions", "/v1/completions")
# Queue and wait estimate for the caller. /tellico/* on the published host is
# the phone relay's, so the same payload is also served under /v1, which every
# front end already routes here.
STATUS_PATHS = ("/tellico/status", "/v1/tellico/status")
HOP_BY_HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "date",
    "server",
}


def log(message):
    sys.stdout.write(
        "%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime()), message)
    )
    sys.stdout.flush()


def parse_nodes(spec):
    """"node0=127.0.0.1:18080 node1=..." -> [(label, host, port), ...]"""
    nodes = []
    for item in spec.split():
        label, _, address = item.partition("=")
        host, _, port = address.rpartition(":")
        if not (label and host and port.isdigit()):
            raise SystemExit("tellico-gateway: bad TELLICO_GATEWAY_NODES item: %r" % item)
        nodes.append((label, host, int(port)))
    if not nodes:
        raise SystemExit("tellico-gateway: TELLICO_GATEWAY_NODES is empty")
    return nodes


NODES = parse_nodes(
    _env(
        "TELLICO_GATEWAY_NODES",
        "node0=127.0.0.1:18080 node1=127.0.0.1:18081",
    )
)

# How many slots the gateway may hold at once. Unset, it is every slot it
# knows of (nodes x SLOTS), which suits a node the gateway has to itself. On
# Tellico the installer writes 3 of the four, so a direct opencode-tellico
# lead is never blocked behind API users; an explicit value always wins.
MAX_INFLIGHT = _env_int("TELLICO_GATEWAY_MAX_INFLIGHT", len(NODES) * SLOTS)


class Keys:
    """Per-user API keys, stored as hashes and reloaded when the file changes.

    Each line is "<sha256-hex> <user> [max_parallel]". The gateway never sees
    or stores a plaintext key: tellico-gateway add-user prints it once.
    """

    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        self._stamp = None
        self._entries = {}

    def _reload_locked(self):
        try:
            stat = os.stat(self.path)
        except OSError:
            self._entries = {}
            self._stamp = None
            return
        stamp = (stat.st_mtime_ns, stat.st_size)
        if stamp == self._stamp:
            return
        entries = {}
        with open(self.path, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                fields = line.split()
                digest, user = fields[0].lower(), fields[1]
                limit = DEFAULT_MAX_PARALLEL
                if len(fields) > 2:
                    try:
                        limit = max(1, int(fields[2]))
                    except ValueError:
                        pass
                entries[digest] = (user, limit)
        self._entries = entries
        self._stamp = stamp

    def lookup(self, presented):
        """Return (user, max_parallel) or None, comparing in constant time."""
        digest = hashlib.sha256(presented.encode("utf-8")).hexdigest()
        with self._lock:
            self._reload_locked()
            entries = self._entries
        for known, value in entries.items():
            if hmac.compare_digest(known, digest):
                return value
        return None


# Admission classes, highest priority first. X-Tellico-Class picks one; absent
# or unknown, a request marked X-Tellico-Role: worker is "worker" and anything
# else "interactive", which is how the gateway behaved before classes.
CLASSES = ("interactive", "worker", "batch", "prefetch")
CLASS_RANK = {name: rank for rank, name in enumerate(CLASSES)}
# Work nobody is waiting for; see Pool._admissible.
BULK = ("batch", "prefetch")
# Streams remembered for slot affinity, least recently used dropped first.
STREAM_MEMORY = 1000
# Completed requests whose median duration estimates the wait on /tellico/status.
DURATION_MEMORY = 50


def request_class(header, role):
    """The admission class for an X-Tellico-Class value and a role."""
    value = (header or "").strip().lower()
    if value in CLASS_RANK:
        return value
    return "worker" if role == "worker" else "interactive"


class Lease:
    """One admitted request: what it holds, so release gives back exactly that."""

    __slots__ = ("user", "label", "cls", "slot", "assigned", "queued", "started", "released")

    def __init__(self, user, label, cls, slot, assigned, queued):
        self.user = user
        self.label = label
        self.cls = cls
        # The slot this request is known to occupy (sent as id_slot, by the
        # gateway or the client), or None when llama-server chooses.
        self.slot = slot
        # Whether the gateway itself wrote id_slot into the forwarded body.
        self.assigned = assigned
        self.queued = queued
        self.started = time.monotonic()
        self.released = False


class _Ticket:
    """A request waiting for admission."""

    __slots__ = ("seq", "rank", "cls", "user", "limit", "want", "fallback")

    def __init__(self, seq, cls, user, limit, want, fallback):
        self.seq = seq
        self.rank = CLASS_RANK[cls]
        self.cls = cls
        self.user = user
        self.limit = limit
        self.want = list(want)
        self.fallback = list(fallback)


class Pool:
    """Admission control, node selection and slot accounting under one lock.

    Both the global cap and the per-user cap are waited on together, so a
    request never holds one budget while queuing for the other.

    Waiting requests are admitted in order of class (CLASSES), then the user
    with the fewest requests in flight -- so when several users wait, one
    already holding a slot goes after those holding none -- then arrival.
    A request that cannot start for a reason of its own (its user's limit,
    no node it may use) does not hold up the ones behind it.
    """

    def __init__(self, nodes, max_inflight, slots=None, stream_memory=STREAM_MEMORY):
        self.max_inflight = max_inflight
        self.slots = max(1, slots if slots is not None else SLOTS)
        self.stream_memory = stream_memory
        self._cond = threading.Condition()
        self._inflight = 0
        # Background (every class but interactive) in flight, for the
        # reservation in _admissible.
        self._background_inflight = 0
        # batch and prefetch in flight, for the bulk reservation.
        self._bulk_inflight = 0
        self._waiting = []
        self._seq = 0
        self._per_user = {}
        self._per_node = {label: 0 for label, _, _ in nodes}
        # Slot accounting per node: how many of the gateway's requests are
        # known to be on each slot, how many are on a slot llama-server chose
        # (unknown to us), and when each slot was last handed out.
        self._slot_busy = {label: [0] * self.slots for label, _, _ in nodes}
        self._unplaced = {label: 0 for label, _, _ in nodes}
        self._slot_used = {label: [0.0] * self.slots for label, _, _ in nodes}
        self._streams = OrderedDict()  # stream id -> (label, slot)
        self._durations = deque(maxlen=DURATION_MEMORY)
        self._healthy = {label: False for label, _, _ in nodes}
        self._upstream_model = {label: None for label, _, _ in nodes}
        # Wall-clock end of each node's Slurm job, when known (slurm_loop).
        self._ends = {label: None for label, _, _ in nodes}

    def set_ends(self, ends):
        """{label: epoch seconds or None}. Labels left out become unknown."""
        with self._cond:
            for label in self._ends:
                before = self._draining(label)
                self._ends[label] = ends.get(label)
                if before != self._draining(label):
                    log("node %s is %s" % (label, "draining" if not before else "no longer draining"))
            self._cond.notify_all()

    def _draining(self, label):
        end = self._ends.get(label)
        return end is not None and end - time.time() < DRAIN_SECONDS

    def set_health(self, label, healthy, upstream_model=None):
        with self._cond:
            was = self._healthy[label]
            self._healthy[label] = healthy
            if upstream_model:
                self._upstream_model[label] = upstream_model
            if healthy and not was:
                self._cond.notify_all()
        if was != healthy:
            log("node %s is %s" % (label, "up" if healthy else "down"))

    def healthy_labels(self):
        with self._cond:
            return [label for label, up in self._healthy.items() if up]

    def upstream_model(self, label):
        with self._cond:
            return self._upstream_model.get(label)

    def _queued_by_class(self):
        queued = {name: 0 for name in CLASSES}
        for ticket in self._waiting:
            queued[ticket.cls] += 1
        return queued

    def snapshot(self):
        with self._cond:
            queued = self._queued_by_class()
            return {
                "inflight": self._inflight,
                "max_inflight": self.max_inflight,
                # Kept under their old names for the dashboard: background
                # (non-interactive) requests in flight, interactive ones queued.
                "workers_inflight": self._background_inflight,
                "leads_waiting": queued["interactive"],
                "queued": queued,
                "slots": self.slots,
                "users": dict(self._per_user),
                "nodes": {
                    label: {
                        "status": "up" if self._healthy[label] else "down",
                        "inflight": self._per_node[label],
                        "slot_busy": list(self._slot_busy[label]),
                        "ends": self._ends[label],
                        "draining": self._draining(label),
                    }
                    for label in self._healthy
                },
            }

    def status(self, user):
        """The /tellico/status payload for one user: counts only, no names.

        est_wait_s is the median duration of recent requests times the queue
        ahead of a new interactive request, over the gateway's slots. A new
        request with no free slot also waits for one running request, so it
        counts itself as ahead then; with nothing completed yet the median is 0.
        """
        with self._cond:
            queued = self._queued_by_class()
            mine = sum(1 for ticket in self._waiting if ticket.user == user)
            ahead = queued["interactive"]
            if self._inflight >= self.max_inflight:
                ahead += 1
            median = statistics.median(self._durations) if self._durations else 0.0
            return {
                "slots": self.max_inflight,
                "inflight": self._inflight,
                "queued": queued,
                "est_wait_s": round(median * ahead / max(1, self.max_inflight), 1),
                "you": {"inflight": self._per_user.get(user, 0), "queued": mine},
            }

    def _admissible(self, ticket):
        """Whether ticket could start now, ignoring anyone ahead of it."""
        if self._inflight >= self.max_inflight:
            return False
        if self._per_user.get(ticket.user, 0) >= ticket.limit:
            return False
        if not self._options(ticket.want, ticket.fallback):
            return False
        # Background work together holds at most all but one slot, so an
        # interactive request arriving later never finds every slot taken.
        # Only from three slots up: with one or two, reserving one would
        # leave background work a single slot or none.
        if (ticket.rank and self.max_inflight >= 3
                and self._background_inflight >= self.max_inflight - 1):
            return False
        # Independently, batch and prefetch together never hold every slot
        # from two up, so on a two-slot node bulk work cannot take both while
        # two workers still may run at once.
        if (ticket.cls in BULK and self.max_inflight >= 2
                and self._bulk_inflight >= self.max_inflight - 1):
            return False
        return True

    def _first_admissible(self):
        order = sorted(
            self._waiting,
            key=lambda t: (t.rank, self._per_user.get(t.user, 0), t.seq),
        )
        for ticket in order:
            if self._admissible(ticket):
                return ticket
        return None

    def _options(self, want, fallback):
        """The nodes a request may use now, best first, or [] if none is up.

        A node that is up and not draining in want, else one in fallback,
        else a draining one -- a node in its last minutes still beats a 503.
        """
        up = [l for l in want if self._healthy[l]]
        spare = [l for l in fallback if self._healthy[l] and l not in want]
        for tier in (up, spare):
            fresh = [l for l in tier if not self._draining(l)]
            if fresh:
                return fresh
        return up or spare

    def _free_slots(self, label):
        """Slots of label certainly free by the gateway's accounting.

        With a request on a slot llama-server chose, which one is unknown, so
        none is certainly free; llama-server then picks a free one itself.
        """
        if self._unplaced[label]:
            return []
        if self._per_node[label] >= self.slots:
            return []
        return [s for s, busy in enumerate(self._slot_busy[label]) if not busy]

    def _choose_node(self, options, stream):
        # A stream goes back to the node of its last slot while that slot is
        # free: its cached prompt is there.
        if stream is not None:
            last = self._streams.get(stream)
            if last and last[0] in options and last[1] in self._free_slots(last[0]):
                return last[0]
        return min(options, key=lambda l: self._per_node[l])

    def _remember(self, stream, label, slot):
        self._streams[stream] = (label, slot)
        self._streams.move_to_end(stream)
        while len(self._streams) > self.stream_memory:
            self._streams.popitem(last=False)

    def _place(self, label, stream, client_slot, affinity):
        """(slot, assigned) for a request starting on label; see Lease."""
        if client_slot is not None:
            # The client chose; never override it, but count it.
            if isinstance(client_slot, int) and not isinstance(client_slot, bool) \
                    and 0 <= client_slot < self.slots:
                if stream is not None:
                    self._remember(stream, label, client_slot)
                return client_slot, False
            return None, False
        if stream is not None and affinity:
            free = self._free_slots(label)
            if free:
                last = self._streams.get(stream)
                if last and last[0] == label and last[1] in free:
                    slot = last[1]
                else:
                    # Any free slot: the one handed out longest ago, which is
                    # the least likely to hold another stream's live prompt.
                    slot = min(free, key=lambda s: self._slot_used[label][s])
                self._remember(stream, label, slot)
                return slot, True
        return None, False

    def admit(self, user, user_limit, want, timeout, role="lead", fallback=(),
              cls=None, stream=None, client_slot=None, affinity=True):
        """Wait for a slot and return (Lease, None), or (None, reason).

        want is a list of acceptable node labels; the least busy healthy one
        wins, or a stream's last node while its slot is free. fallback lists
        nodes to use only when none in want is up or all of those are
        draining. reason is "timeout" or "unavailable". cls is an admission
        class (see request_class; None derives it from role). With a stream
        id and affinity, the lease names a slot for id_slot when one is
        certainly free; client_slot is an id_slot the client set itself.
        """
        cls = cls if cls in CLASS_RANK else request_class(None, role)
        deadline = time.monotonic() + timeout
        started = time.monotonic()
        outage_deadline = None
        with self._cond:
            self._seq += 1
            ticket = _Ticket(self._seq, cls, user, user_limit, want, fallback)
            self._waiting.append(ticket)
            try:
                while True:
                    options = self._options(ticket.want, ticket.fallback)
                    if options and self._first_admissible() is ticket:
                        label = self._choose_node(options, stream)
                        slot, assigned = self._place(label, stream, client_slot, affinity)
                        self._inflight += 1
                        self._per_user[user] = self._per_user.get(user, 0) + 1
                        self._per_node[label] += 1
                        if ticket.rank:
                            self._background_inflight += 1
                        if cls in BULK:
                            self._bulk_inflight += 1
                        if slot is None:
                            self._unplaced[label] += 1
                        else:
                            self._slot_busy[label][slot] += 1
                            self._slot_used[label][slot] = time.monotonic()
                        return Lease(user, label, cls, slot, assigned,
                                     time.monotonic() - started), None
                    if not options:
                        # Nothing to queue behind. A node coming back from a
                        # handover or a restart is worth a short wait; an
                        # allocation that is gone is not, so this is bounded
                        # by OUTAGE_WAIT rather than the queue timeout.
                        if outage_deadline is None:
                            outage_deadline = time.monotonic() + OUTAGE_WAIT
                        if time.monotonic() >= outage_deadline:
                            return None, "unavailable"
                    else:
                        outage_deadline = None
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return None, ("timeout" if options else "unavailable")
                    self._cond.wait(min(remaining, 1.0))
            finally:
                self._waiting.remove(ticket)
                # Leaving the queue, admitted or not, may make another
                # request the first that can start.
                self._cond.notify_all()

    def acquire(self, user, user_limit, want, timeout, role="lead", fallback=()):
        """admit() without streams, as (label, queued_seconds) or (None, reason).

        Release with release(user, label, role).
        """
        lease, reason = self.admit(user, user_limit, want, timeout, role, fallback)
        if lease is None:
            return None, reason
        return lease.label, lease.queued

    def release(self, lease, label=None, role=None, completed=False):
        """Give back what a lease holds, once; later calls do nothing.

        completed records the request's duration for the wait estimate. The
        older form release(user, label, role) releases a request admitted
        through acquire().
        """
        with self._cond:
            if not isinstance(lease, Lease):
                lease = Lease(lease, label, request_class(None, role), None, False, 0.0)
            if lease.released:
                return
            lease.released = True
            label = lease.label
            self._inflight = max(0, self._inflight - 1)
            if CLASS_RANK[lease.cls]:
                self._background_inflight = max(0, self._background_inflight - 1)
            if lease.cls in BULK:
                self._bulk_inflight = max(0, self._bulk_inflight - 1)
            self._per_node[label] = max(0, self._per_node[label] - 1)
            if lease.slot is None:
                self._unplaced[label] = max(0, self._unplaced[label] - 1)
            else:
                self._slot_busy[label][lease.slot] = max(0, self._slot_busy[label][lease.slot] - 1)
            left = self._per_user.get(lease.user, 1) - 1
            if left > 0:
                self._per_user[lease.user] = left
            else:
                self._per_user.pop(lease.user, None)
            if completed:
                self._durations.append(time.monotonic() - lease.started)
            self._cond.notify_all()


def read_upstream_key():
    with open(UPSTREAM_KEY_FILE, "r", encoding="utf-8") as handle:
        return handle.read().strip()


def write_state(pool):
    """Publish a snapshot for the monitor. Best effort: never break a request."""
    try:
        os.makedirs(RUNTIME_DIR, mode=0o700, exist_ok=True)
        payload = pool.snapshot()
        payload["time"] = time.time()
        payload["model"] = MODEL
        temporary = STATE_PATH + ".tmp"
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        os.chmod(temporary, 0o600)
        os.replace(temporary, STATE_PATH)
    except OSError:
        pass


def state_loop(pool, stop):
    while not stop.is_set():
        write_state(pool)
        stop.wait(1.0)


def health_loop(pool, nodes, stop):
    """Poll each node's /v1/models, which checks reachability and the key."""
    while not stop.is_set():
        try:
            key = read_upstream_key()
        except OSError as error:
            log("cannot read upstream key: %s" % error)
            key = None
        for label, host, port in nodes:
            healthy, model_id = False, None
            if key:
                conn = None
                try:
                    conn = http.client.HTTPConnection(host, port, timeout=5)
                    conn.request(
                        "GET", "/v1/models", headers={"Authorization": "Bearer " + key}
                    )
                    response = conn.getresponse()
                    payload = response.read()
                    if response.status == 200:
                        healthy = True
                        try:
                            data = json.loads(payload).get("data") or []
                            if data:
                                model_id = data[0].get("id")
                        except (ValueError, AttributeError):
                            pass
                except (OSError, http.client.HTTPException):
                    healthy = False
                finally:
                    if conn is not None:
                        conn.close()
            pool.set_health(label, healthy, model_id)
        # Poll faster while a node is down, so it is used again soon after a
        # handover instead of up to HEALTH_INTERVAL later.
        stop.wait(2 if len(pool.healthy_labels()) < len(nodes) else HEALTH_INTERVAL)


def expand_nodelist(spec):
    """"tellico-compute[0-1,3]" -> ["tellico-compute0", "tellico-compute1", ...]."""
    names = []
    for prefix, ranges, plain in re.findall(r"([^,\[]+)\[([^\]]*)\]|([^,\[\]]+)", spec):
        if plain:
            names.append(plain.strip())
            continue
        for part in ranges.split(","):
            low, _, high = part.partition("-")
            if high:
                width = len(low)
                names.extend("%s%0*d" % (prefix, width, n) for n in range(int(low), int(high) + 1))
            elif low:
                names.append(prefix + low)
    return [n for n in names if n]


def parse_left(text):
    """Slurm's %L ("1-02:03:04", "02:03:04", "03:04") as seconds, or None."""
    text = text.strip()
    days = 0
    if "-" in text:
        head, text = text.split("-", 1)
        if not head.isdigit():
            return None
        days = int(head)
    parts = text.split(":")
    if not all(p.isdigit() for p in parts) or not 1 <= len(parts) <= 3:
        return None
    seconds = 0
    for part in parts:
        seconds = seconds * 60 + int(part)
    if len(parts) == 1:
        seconds *= 60
    return days * 86400 + seconds


def job_ends(text, host_labels, now=None):
    """squeue "%N|%L" lines -> {label: end epoch}, the soonest end per node."""
    now = now or time.time()
    ends = {}
    for line in text.splitlines():
        nodelist, _, left = line.strip().partition("|")
        seconds = parse_left(left)
        if seconds is None:
            continue
        for host in expand_nodelist(nodelist):
            label = host_labels.get(host)
            if label and (label not in ends or now + seconds < ends[label]):
                ends[label] = now + seconds
    return ends


def slurm_loop(pool, stop):
    """Learn each node's walltime end, so a node can drain before it goes."""
    host_labels = {}
    for item in _env(
        "TELLICO_GATEWAY_NODE_HOSTS", "node0=tellico-compute0 node1=tellico-compute1"
    ).split():
        label, _, host = item.partition("=")
        host_labels[host] = label
    command = "squeue -h -t RUNNING -u %s -n %s -o '%%N|%%L'" % (SLURM_USER, SLURM_JOB)
    while not stop.is_set():
        try:
            result = subprocess.run(
                ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", SLURM_SSH, command],
                capture_output=True, text=True, timeout=30, check=False,
                stdin=subprocess.DEVNULL,
            )
            if result.returncode == 0:
                pool.set_ends(job_ends(result.stdout, host_labels))
        except (OSError, subprocess.SubprocessError) as error:
            # Unknown ends mean no draining, which is how it was before.
            log("slurm: squeue failed: %s" % error.__class__.__name__)
        stop.wait(DRAIN_EVERY)


KEYS = Keys(KEYS_FILE)
POOL = Pool(NODES, MAX_INFLIGHT)
NODE_BY_LABEL = {label: (host, port) for label, host, port in NODES}
ALL_LABELS = [label for label, _, _ in NODES]
# Pooled name routes to either node; the suffixed names pin one, which is what
# a caller wants when it is driving both nodes itself.
MODEL_ROUTES = {}
for _name in [MODEL] + [a for a in MODEL_ALIASES if a != MODEL]:
    MODEL_ROUTES[_name] = ALL_LABELS
    for _label in ALL_LABELS:
        MODEL_ROUTES["%s-%s" % (_name, _label)] = [_label]


def parse_vision(spec):
    """"qwen3-vl-8b=127.0.0.1:18190" -> ("qwen3-vl-8b", "127.0.0.1", 18190)."""
    if not spec.strip():
        return None
    name, _, address = spec.strip().partition("=")
    host, _, port = address.rpartition(":")
    if not (name and host and port.isdigit()):
        raise SystemExit("tellico-gateway: bad TELLICO_GATEWAY_VISION: %r" % spec)
    if name == MODEL or name.startswith(MODEL + "-"):
        raise SystemExit("tellico-gateway: vision model %r is also a cluster model" % name)
    # An alias of the same name gives way: qwen3-vl-8b is a default alias
    # (the retired CPU model's id), and a host that still runs a separate
    # model under that name must keep reaching it, not stop starting.
    for route in [name] + ["%s-%s" % (name, label) for label in ALL_LABELS]:
        MODEL_ROUTES.pop(route, None)
    return name, host, int(port)


VISION_ROUTE = parse_vision(VISION)
VISION_SLOTS = threading.BoundedSemaphore(max(1, VISION_PARALLEL))


def vision_up(timeout=0.5):
    """Whether the vision server accepts a connection; cheap, it is local."""
    if VISION_ROUTE is None:
        return False
    try:
        socket.create_connection(VISION_ROUTE[1:], timeout=timeout).close()
        return True
    except OSError:
        return False


def _item_text(item):
    """Plain text of one Responses input item, whatever shape it uses."""
    content = item.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for piece in content:
            if isinstance(piece, dict) and piece.get("text"):
                parts.append(piece["text"])
            elif isinstance(piece, str):
                parts.append(piece)
        return "\n".join(parts)
    return ""


def fold_system_items(payload):
    """Merge developer and system input items into `instructions`.

    llama.cpp turns `instructions` and any developer item into separate system
    messages, and the Qwen chat template raises "System message must be at the
    beginning" on the second one. Codex always sends both, so every Codex
    request would fail. Folding them into one leading system message is the
    smallest change that keeps the content and satisfies the template.
    """
    items = payload.get("input")
    if not isinstance(items, list):
        return payload

    folded, kept = [], []
    for item in items:
        if (
            isinstance(item, dict)
            and item.get("role") in ("developer", "system")
            and item.get("type") in (None, "message")
        ):
            text = _item_text(item)
            if text:
                folded.append(text)
        else:
            kept.append(item)

    if not folded:
        return payload

    merged = dict(payload)
    existing = (payload.get("instructions") or "").rstrip()
    joined = "\n\n".join(folded)
    merged["instructions"] = (existing + "\n\n" + joined) if existing else joined
    merged["input"] = kept
    return merged


class SmoothStream:
    """Play an SSE stream out at an even rate behind a small buffer.

    A reader thread splits upstream bytes into events and timestamps them; the
    caller's thread writes them out spaced by the recent average arrival
    period, slowed while less than `delay` seconds is buffered and sped up
    while more is, so a stall shorter than the buffer is absorbed instead of
    shown. Rate and buffer are measured over a window that includes stalls,
    which is what makes the long-run output rate match the input.

    Tool-call deltas are for a program, not a reader: the first one flushes
    the buffer and the rest of the stream passes straight through, so an
    agent's turn ends when the server's does.
    """

    # Seconds of arrivals the rate is averaged over: longer than one cycle of
    # --prefill-pace stall and recovery, so the rate does not swing with it.
    WINDOW = 8.0

    def __init__(self, read1, delay, clock=time.monotonic):
        self._read1 = read1
        self._delay = delay
        self._clock = clock
        self._cond = threading.Condition()
        self._events = []  # (arrival, bytes), oldest first
        self._arrivals = []  # arrival times inside WINDOW
        self._first = None
        self._done = False
        self._error = None
        self._thread = threading.Thread(target=self._pull, daemon=True)
        self._thread.start()

    def _pull(self):
        pending = b""
        try:
            while True:
                chunk = self._read1(8192)
                if not chunk:
                    break
                pending += chunk
                parts = pending.split(b"\n\n")
                pending = parts.pop()
                if parts:
                    now = self._clock()
                    with self._cond:
                        if self._first is None:
                            self._first = now
                        for part in parts:
                            self._events.append((now, part + b"\n\n"))
                            self._arrivals.append(now)
                        self._cond.notify()
        except Exception as error:  # surfaced to the writer after a flush
            self._error = error
        finally:
            with self._cond:
                if pending:
                    self._events.append((self._clock(), pending))
                self._done = True
                self._cond.notify()

    def _period(self, now):
        cutoff = now - self.WINDOW
        while self._arrivals and self._arrivals[0] < cutoff:
            self._arrivals.pop(0)
        span = min(self.WINDOW, now - self._first)
        if not self._arrivals or span <= 0:
            return None
        return span / len(self._arrivals)

    def events(self):
        """Yield event bytes at the pace a reader should see them."""
        passthrough = self._delay <= 0
        started = False
        last_emit = None
        period = 0.0
        while True:
            out = None
            with self._cond:
                while not self._events and not self._done:
                    self._cond.wait()
                if not self._events:
                    break
                now = self._clock()
                if not passthrough and any(b'"tool_calls"' in e for _, e in self._events):
                    passthrough = True
                if passthrough:
                    out = b"".join(e for _, e in self._events)
                    del self._events[:]
                elif not started and not self._done and now - self._first < self._delay:
                    # Pre-buffer: the first token waits `delay` so there is a
                    # reserve to spend on the first stall.
                    self._cond.wait(self._delay - (now - self._first))
                else:
                    started = True
                    period = self._period(now) or period
                    buffered = len(self._events) * period
                    if self._done:
                        factor = 0.5  # upstream finished: drain at 2x
                    elif buffered <= 0:
                        factor = 1.0
                    else:
                        factor = max(0.5, min(2.0, self._delay / buffered))
                    due = now if last_emit is None else last_emit + period * factor
                    # Never hold one event much past the buffer's worth.
                    if now >= due or now - self._events[0][0] >= 2.5 * self._delay:
                        out = self._events.pop(0)[1]
                    else:
                        self._cond.wait(due - now)
            if out is not None:
                last_emit = self._clock()
                yield out
        self._thread.join(1)
        if self._error is not None:
            raise self._error


# The tail of a streamed response kept for its closing chunk, which is where
# llama.cpp reports what the request cost.
USAGE_TAIL = 16384


def usage_from_body(body):
    """What one request cost, from llama.cpp's own report.

    A streamed answer ends with a chunk carrying "timings" (and "usage" only if
    the client asked for it); a plain answer carries both. The timings are the
    server's: cache_n prompt tokens reused from the slot's cache, prompt_n
    tokens actually read, predicted_n generated, and how long each took. Best
    effort -- anything unparseable leaves the fields out.
    """
    found = {}
    finish = None
    for line in reversed(body.split(b"\n")):
        line = line.strip()
        if line.startswith(b"data:"):
            line = line[5:].strip()
        if not line.startswith(b"{"):
            continue
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if not isinstance(item, dict):
            continue
        choices = item.get("choices")
        if finish is None and isinstance(choices, list) and choices and isinstance(choices[0], dict):
            finish = choices[0].get("finish_reason")
        if "timings" in found or "usage" in found:
            if finish is not None:
                break
            continue
        for name in ("timings", "usage"):
            if isinstance(item.get(name), dict):
                found[name] = item[name]
    usage = {}
    timings = found.get("timings") or {}
    reported = found.get("usage") or {}
    try:
        if timings:
            cached = int(timings.get("cache_n") or 0)
            read = int(timings.get("prompt_n") or 0)
            usage.update(
                prompt_tokens=cached + read,
                completion_tokens=int(timings.get("predicted_n") or 0),
                cache=cached,
                prompt_ms=int(round(float(timings.get("prompt_ms") or 0))),
                gen_ms=int(round(float(timings.get("predicted_ms") or 0))),
                draft=int(timings.get("draft_n") or 0),
                accepted=int(timings.get("draft_n_accepted") or 0),
            )
        for name in ("prompt_tokens", "completion_tokens"):
            if name in reported:
                usage[name] = int(reported[name])
    except (TypeError, ValueError):
        pass
    if isinstance(finish, str) and re.match(r"^[a-z_]{1,32}$", finish):
        usage["finish"] = finish
    return usage


def stream_header(value):
    """An X-Tellico-Stream id, or None when absent or unusable."""
    value = (value or "").strip()
    if not value or len(value) > 256:
        return None
    return value


def stream_tag(stream_id):
    """A short, stable tag for a stream id in the log, never the id itself."""
    if stream_id is None:
        return "-"
    return hashlib.sha256(stream_id.encode("utf-8")).hexdigest()[:8]


def split_node_prefix(path):
    """"/v1/node0/chat/completions" -> (["node0"], "/v1/chat/completions").

    Lets a caller pin a node by base URL instead of by model name, which is
    what an OpenAI-compatible client with one base URL per provider needs.
    Returns (None, path) when there is no node prefix.
    """
    if path.startswith("/v1/"):
        head, _, rest = path[4:].partition("/")
        if head in NODE_BY_LABEL and rest:
            return [head], "/v1/" + rest
    return None, path


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "tellico-gateway"
    sys_version = ""

    def log_message(self, fmt, *args):
        """Silence the default per-request stderr line; we log our own."""

    def send_json(self, status, payload, extra_headers=None):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status, message, kind, extra_headers=None):
        self.send_json(
            status,
            {"error": {"message": message, "type": kind, "code": status}},
            extra_headers,
        )

    def authenticate(self):
        header = self.headers.get("Authorization", "")
        presented = ""
        if header.lower().startswith("bearer "):
            presented = header[7:].strip()
        if not presented:
            presented = (self.headers.get("x-api-key") or "").strip()
        if not presented:
            return None
        return KEYS.lookup(presented)

    def models_payload(self):
        snapshot = POOL.snapshot()
        data = []
        for name, labels in MODEL_ROUTES.items():
            up = any(snapshot["nodes"][l]["status"] == "up" for l in labels)
            data.append(
                {
                    "id": name,
                    "object": "model",
                    "owned_by": "tellico",
                    "context_length": CONTEXT,
                    "status": "up" if up else "down",
                    "capabilities": ["completion", "multimodal"] if MULTIMODAL else ["completion"],
                }
            )
        if VISION_ROUTE is not None:
            data.append(
                {
                    "id": VISION_ROUTE[0],
                    "object": "model",
                    "owned_by": "tellico",
                    "context_length": VISION_CONTEXT,
                    "status": "up" if vision_up() else "down",
                    "capabilities": ["completion", "multimodal"],
                }
            )
        data.sort(key=lambda entry: entry["id"])
        # Codex's model lister insists on a "models" array alongside "data",
        # and llama.cpp's own /v1/models carries both; mirror that so it does
        # not log a decode error on every session.
        models = [
            {
                "name": entry["id"],
                "model": entry["id"],
                # Codex's decoder requires slug; llama.cpp omits it, which is
                # why its own /v1/models fails to decode there too.
                "slug": entry["id"],
                "type": "model",
                "description": "",
                "tags": [],
                "capabilities": entry["capabilities"],
            }
            for entry in data
        ]
        return {"object": "list", "data": data, "models": models}

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        _, path = split_node_prefix(path)
        if path == "/health":
            snapshot = POOL.snapshot()
            healthy = any(n["status"] == "up" for n in snapshot["nodes"].values())
            self.send_json(
                200 if healthy else 503,
                {
                    "status": "ok" if healthy else "no_allocation",
                    "inflight": snapshot["inflight"],
                    "max_inflight": snapshot["max_inflight"],
                    "nodes": {k: v["status"] for k, v in snapshot["nodes"].items()},
                },
            )
            return
        if path == "/v1/models":
            if not self.authenticate():
                self.send_error_json(401, "Invalid API key.", "invalid_request_error")
                return
            self.send_json(200, self.models_payload())
            return
        if path in STATUS_PATHS:
            identity = self.authenticate()
            if not identity:
                self.send_error_json(401, "Invalid API key.", "invalid_request_error")
                return
            # Counts for everyone, but only the caller's own requests by name.
            self.send_json(200, POOL.status(identity[0]), {"Cache-Control": "no-store"})
            return
        self.send_error_json(404, "Unknown path: %s" % path, "invalid_request_error")

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        prefix_labels, path = split_node_prefix(path)
        if path not in PROXY_PATHS:
            self.send_error_json(
                404, "Unknown path: %s" % path, "invalid_request_error"
            )
            return

        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            self.close_connection = True
            self.send_error_json(
                411,
                "A Content-Length is required; chunked request bodies are not "
                "accepted.",
                "invalid_request_error",
            )
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0:
            self.close_connection = True
            self.send_error_json(400, "Bad Content-Length.", "invalid_request_error")
            return
        if length > MAX_BODY:
            self.close_connection = True
            self.send_error_json(413, "Request body too large.", "invalid_request_error")
            return

        body = self.rfile.read(length) if length else b""

        identity = self.authenticate()
        if not identity:
            self.send_error_json(401, "Invalid API key.", "invalid_request_error")
            return
        user, user_limit = identity
        role = "worker" if (self.headers.get("X-Tellico-Role") or "").strip().lower() == "worker" else "lead"
        cls = request_class(self.headers.get("X-Tellico-Class"), role)
        stream_id = stream_header(self.headers.get("X-Tellico-Stream"))

        try:
            payload = json.loads(body or b"{}")
            if not isinstance(payload, dict):
                raise ValueError("body must be a JSON object")
        except ValueError as error:
            self.send_error_json(
                400, "Invalid JSON body: %s" % error, "invalid_request_error"
            )
            return

        requested = payload.get("model") or MODEL
        if VISION_ROUTE is not None and requested == VISION_ROUTE[0]:
            self.serve_vision(path, prefix_labels, payload, user)
            return
        labels = MODEL_ROUTES.get(requested)
        if labels is None:
            available = sorted(MODEL_ROUTES) + ([VISION_ROUTE[0]] if VISION_ROUTE else [])
            self.send_error_json(
                404,
                "Unknown model %r. Available: %s."
                % (requested, ", ".join(sorted(available))),
                "invalid_request_error",
            )
            return

        if prefix_labels is not None:
            # The URL pinned a node and the model name may pin one too; honour
            # both, and say so rather than silently picking one.
            labels = [label for label in labels if label in prefix_labels]
            if not labels:
                self.send_error_json(
                    400,
                    "Model %r cannot run on %s, which this URL pins."
                    % (requested, ", ".join(prefix_labels)),
                    "invalid_request_error",
                )
                return

        stream = bool(payload.get("stream"))
        try:
            upstream_key = read_upstream_key()
        except OSError as error:
            log("user=%s upstream key unreadable: %s" % (user, error))
            self.send_error_json(
                503, "Gateway cannot read its cluster credential.", "api_error"
            )
            return

        remaining = list(labels)
        # A pinned request may run on another node when its own is down or
        # draining (PIN_FALLBACK); the pin still decides while it is up.
        fallback = [l for l in ALL_LABELS if l not in labels] if PIN_FALLBACK else []
        # Soft slot affinity is only for the endpoints where llama-server
        # reads id_slot; a client's own id_slot is never replaced.
        client_slot = payload.get("id_slot") if "id_slot" in payload else None
        affinity = path in SLOT_PATHS
        queued = 0.0
        while remaining or fallback:
            lease, outcome = POOL.admit(
                user, user_limit, remaining, QUEUE_TIMEOUT, role, fallback,
                cls=cls, stream=stream_id, client_slot=client_slot, affinity=affinity,
            )
            if lease is None:
                self.report_unavailable(user, requested, outcome, queued)
                return
            label = lease.label
            completed = False
            try:
                queued += lease.queued
                host, port = NODE_BY_LABEL[label]
                # Send upstream whatever name that server advertises; the
                # pinned and pooled names are ours, not llama.cpp's.
                upstream_model = POOL.upstream_model(label)
                sent = fold_system_items(payload) if path == "/v1/responses" else dict(payload)
                if upstream_model:
                    sent["model"] = upstream_model
                if lease.assigned:
                    sent["id_slot"] = lease.slot
                wire = json.dumps(sent).encode("utf-8")
                started = time.monotonic()
                self._headers_sent = False
                try:
                    status, usage = self.forward(
                        path, host, port, wire, stream, upstream_key, cls == "interactive"
                    )
                except (OSError, http.client.HTTPException) as error:
                    POOL.set_health(label, False)
                    if self._headers_sent:
                        # The upstream died mid-answer. Part of a response is
                        # already on the wire, so nothing can be retried or
                        # reported; end the connection so the client sees it.
                        self.close_connection = True
                        log("user=%s model=%s node=%s failed mid-response: %s"
                            % (user, requested, label, error.__class__.__name__))
                        return
                    remaining = [l for l in remaining if l != label]
                    fallback = [l for l in fallback if l != label]
                    if remaining or fallback:
                        log(
                            "user=%s model=%s node=%s unreachable (%s), retrying"
                            % (user, requested, label, error.__class__.__name__)
                        )
                        continue
                    log("user=%s model=%s node=%s failed: %s" % (user, requested, label, error))
                    self.send_error_json(
                        502,
                        "The model server on %s did not answer: %s. The Slurm "
                        "allocation may have ended." % (label, error),
                        "api_error",
                    )
                    return
                completed = True
            finally:
                # Every path out -- answer, error, retry, a client gone, an
                # exception -- gives the slot back exactly once.
                POOL.release(lease, completed=completed)
            # The first fields are what tellico_monitor and the dashboard
            # have always parsed; the rest were added later, so readers
            # must treat every one of them as optional.
            log(
                "user=%s model=%s node=%s status=%s queued=%.1fs dur=%.1fs "
                "stream=%d in=%s out=%s role=%s cache=%s pms=%s gms=%s "
                "draft=%s acc=%s finish=%s gone=%d class=%s sid=%s slot=%s"
                % (
                    user,
                    requested,
                    label,
                    status,
                    queued,
                    time.monotonic() - started,
                    1 if stream else 0,
                    usage.get("prompt_tokens", "-"),
                    usage.get("completion_tokens", "-"),
                    role,
                    usage.get("cache", "-"),
                    usage.get("prompt_ms", "-"),
                    usage.get("gen_ms", "-"),
                    usage.get("draft", "-"),
                    usage.get("accepted", "-"),
                    usage.get("finish", "-"),
                    1 if usage.get("gone") else 0,
                    cls,
                    stream_tag(stream_id),
                    "-" if lease.slot is None else lease.slot,
                )
            )
            return

    def serve_vision(self, path, prefix_labels, payload, user):
        """Proxy one request to the vision server, one at a time."""
        name, host, port = VISION_ROUTE
        if prefix_labels is not None or path != "/v1/chat/completions":
            self.send_error_json(
                400,
                "Model %r is served only at /v1/chat/completions, with no node "
                "in the URL." % name,
                "invalid_request_error",
            )
            return
        stream = bool(payload.get("stream"))
        started = time.monotonic()
        if not VISION_SLOTS.acquire(timeout=VISION_QUEUE_TIMEOUT):
            log("user=%s model=%s rejected: queued %ds without a slot"
                % (user, name, VISION_QUEUE_TIMEOUT))
            self.send_error_json(
                429,
                "The vision model is busy: it describes one image at a time and "
                "none finished within %ds." % VISION_QUEUE_TIMEOUT,
                "rate_limit_error",
                {"Retry-After": "60"},
            )
            return
        queued = time.monotonic() - started
        try:
            # Its own name upstream too: llama.cpp serves it under that alias.
            wire = json.dumps(dict(payload, model=name)).encode("utf-8")
            try:
                status, usage = self.forward(path, host, port, wire, stream, None, False)
            except (OSError, http.client.HTTPException) as error:
                log("user=%s model=%s failed: %s" % (user, name, error))
                self.send_error_json(
                    502,
                    "The vision model server did not answer: %s." % error,
                    "api_error",
                )
                return
        finally:
            VISION_SLOTS.release()
        log(
            "user=%s model=%s node=vision status=%s queued=%.1fs dur=%.1fs "
            "stream=%d in=%s out=%s role=vision"
            % (user, name, status, queued, time.monotonic() - started - queued,
               1 if stream else 0, usage.get("prompt_tokens", "-"),
               usage.get("completion_tokens", "-"))
        )

    def report_unavailable(self, user, requested, outcome, queued):
        if outcome == "unavailable":
            log("user=%s model=%s rejected: no healthy node" % (user, requested))
            self.send_error_json(
                503,
                "No Tellico model server is reachable. The Slurm allocation "
                "has probably ended; ask the service owner to submit another.",
                "api_error",
                {"Retry-After": "60"},
            )
        else:
            log(
                "user=%s model=%s rejected: queued %ds without a slot"
                % (user, requested, QUEUE_TIMEOUT)
            )
            self.send_error_json(
                429,
                "The cluster is busy: no slot became free within %ds. Tellico "
                "serves only a few concurrent requests." % QUEUE_TIMEOUT,
                "rate_limit_error",
                {"Retry-After": "30"},
            )

    def forward(self, path, host, port, wire, stream, upstream_key, paced=False):
        """Proxy one request. Raises on a connection-level upstream failure.

        paced streams are played out through SmoothStream. A client that
        goes away is not an error: the usage comes back marked "gone".
        Sets self._headers_sent once the response has started.
        """
        conn = http.client.HTTPConnection(host, port, timeout=REQUEST_TIMEOUT)
        headers = {
            "Content-Type": "application/json",
            "Content-Length": str(len(wire)),
            "Accept": self.headers.get("Accept") or "*/*",
        }
        # None for the vision server, which must never see the cluster key.
        if upstream_key:
            headers["Authorization"] = "Bearer " + upstream_key
        try:
            conn.request("POST", path, body=wire, headers=headers)
            response = conn.getresponse()
            passthrough = [
                (name, value)
                for name, value in response.getheaders()
                if name.lower() not in HOP_BY_HOP
            ]

            if not stream:
                payload = response.read()
                usage = usage_from_body(payload)
                self._headers_sent = True
                try:
                    self.send_response(response.status)
                    for name, value in passthrough:
                        self.send_header(name, value)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except OSError:
                    self.close_connection = True
                    usage["gone"] = True
                return response.status, usage

            # Streaming: re-frame as chunked, since the body length is unknown
            # and the client must see each token as it arrives.
            self._headers_sent = True
            self.send_response(response.status)
            for name, value in passthrough:
                self.send_header(name, value)
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            # Pacing is for a person reading: worker requests, and any client
            # that opts out, get chunks as they arrive.
            smooth = (
                SMOOTH_MS > 0
                and response.status == 200
                and paced
                and (self.headers.get("X-Tellico-Smooth") or "").strip() != "0"
            )
            # read1, not read: read(n) on a chunked response blocks until n
            # bytes arrive, which batches dozens of token events into one
            # jarring block. read1 returns as soon as any data is available.
            # Every read is also kept in a short tail, for the usage report
            # in the closing chunk.
            tail = bytearray()

            def read1(size=8192):
                data = response.read1(size)
                tail.extend(data)
                if len(tail) > USAGE_TAIL:
                    del tail[: len(tail) - USAGE_TAIL]
                return data

            if smooth:
                chunks = SmoothStream(read1, SMOOTH_MS / 1000.0).events()
            else:
                chunks = iter(lambda: read1(8192), b"")
            gone = False

            def send(data):
                try:
                    self.wfile.write(data)
                    self.wfile.flush()
                    return True
                except OSError:
                    # Client hung up mid-generation; stop pulling from
                    # upstream. Errors reading upstream still propagate.
                    self.close_connection = True
                    return False

            for chunk in chunks:
                if not send(b"%x\r\n" % len(chunk) + chunk + b"\r\n"):
                    gone = True
                    break
            if not gone and not send(b"0\r\n\r\n"):
                gone = True
            usage = usage_from_body(bytes(tail))
            if gone:
                usage["gone"] = True
            return response.status, usage
        finally:
            conn.close()


def main():
    try:
        read_upstream_key()
    except OSError as error:
        raise SystemExit(
            "tellico-gateway: cannot read the cluster API key at %s (%s).\n"
            "Install the client side first, then run: tellico-qwen-tunnel refresh-key"
            % (UPSTREAM_KEY_FILE, error)
        )
    if not os.path.exists(KEYS_FILE):
        log("warning: no key file at %s; every request will get 401" % KEYS_FILE)
        log("warning: create one with: tellico-gateway add-user <name>")

    stop = threading.Event()
    poller = threading.Thread(
        target=health_loop, args=(POOL, NODES, stop), name="health", daemon=True
    )
    poller.start()

    publisher = threading.Thread(
        target=state_loop, args=(POOL, stop), name="state", daemon=True
    )
    publisher.start()

    if SLURM_SSH:
        threading.Thread(
            target=slurm_loop, args=(POOL, stop), name="slurm", daemon=True
        ).start()

    ThreadingHTTPServer.allow_reuse_address = True
    ThreadingHTTPServer.daemon_threads = True
    try:
        server = ThreadingHTTPServer((BIND, PORT), Handler)
    except OSError as error:
        raise SystemExit("tellico-gateway: cannot bind %s:%d (%s)" % (BIND, PORT, error))
    server.timeout = None
    socket.setdefaulttimeout(None)

    log(
        "listening on %s:%d  model=%s  nodes=%s  slots=%d  max_inflight=%d  drain=%s  vision=%s"
        % (BIND, PORT, MODEL, ",".join(ALL_LABELS), SLOTS, MAX_INFLIGHT,
           ("%ds via %s" % (DRAIN_SECONDS, SLURM_SSH)) if SLURM_SSH else "off",
           ("%s at %s:%d" % VISION_ROUTE) if VISION_ROUTE else "off")
    )
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.server_close()
        log("stopped")


if __name__ == "__main__":
    main()
