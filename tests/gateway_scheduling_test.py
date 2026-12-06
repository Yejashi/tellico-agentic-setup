"""The gateway's scheduling: admission classes, per-user fairness, the
background reservation, soft slot affinity, slot accounting through errors,
/tellico/status and the MAX_INFLIGHT default.

Run by tests/run.sh with `python3 -m unittest discover -s tests -p '*_test.py'`.
"""

import hashlib
import http.client
import importlib.util
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "gateway", "tellico_gateway.py")
ALICE = "sk-tellico-alice-test"
BOB = "sk-tellico-bob-test"


def load_gateway(name, env):
    """Import a fresh copy of the gateway with env set, then restore env."""
    names = set(env) | {"TELLICO_GATEWAY_MAX_INFLIGHT", "TELLICO_GATEWAY_SLOTS"}
    saved = {key: os.environ.get(key) for key in names}
    for key in names:
        os.environ.pop(key, None)
    os.environ.update(env)
    try:
        spec = importlib.util.spec_from_file_location(name, SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


class FakeLlama(BaseHTTPRequestHandler):
    """A llama-server stand-in whose behaviour is chosen by the prompt."""

    protocol_version = "HTTP/1.1"
    seen = []
    release = threading.Event()

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
        FakeLlama.seen.append(body)
        mode = body["messages"][0]["content"]
        if mode == "hold":
            FakeLlama.release.wait(10)
        if mode == "error":
            self.reply(500, {"error": {"message": "boom"}})
            return
        if mode == "stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            try:
                for _ in range(200):
                    data = b'data: {"choices":[{"delta":{"content":"x"}}]}\n\n'
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                    self.wfile.flush()
                    time.sleep(0.02)
                self.wfile.write(b"0\r\n\r\n")
            except OSError:
                pass
            return
        self.reply(200, {
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "timings": {"cache_n": 0, "prompt_n": 5, "predicted_n": 1},
        })

    def reply(self, status, payload):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


# Bound but never listening, and kept open so no other server takes the port:
# a connection to it is refused.
DEAD = socket.socket()
DEAD.bind(("127.0.0.1", 0))


def dead_port():
    return DEAD.getsockname()[1]


LLAMA = serve(FakeLlama)
TMP = tempfile.mkdtemp()
KEYS_PATH = os.path.join(TMP, "keys")
with open(KEYS_PATH, "w") as handle:
    handle.write("%s alice 4\n" % hashlib.sha256(ALICE.encode()).hexdigest())
    handle.write("%s bob 4\n" % hashlib.sha256(BOB.encode()).hexdigest())
UPSTREAM_KEY = os.path.join(TMP, "api-key")
with open(UPSTREAM_KEY, "w") as handle:
    handle.write("cluster-key\n")

G = load_gateway("tellico_gateway_scheduling", {
    "TELLICO_GATEWAY_KEYS": KEYS_PATH,
    "TELLICO_GATEWAY_UPSTREAM_KEY": UPSTREAM_KEY,
    "TELLICO_GATEWAY_NODES": "node0=127.0.0.1:%d node1=127.0.0.1:%d"
    % (LLAMA.server_address[1], dead_port()),
    "TELLICO_GATEWAY_SMOOTH_MS": "0",
    "TELLICO_GATEWAY_RUNTIME": os.path.join(TMP, "runtime"),
})
GATEWAY = serve(G.Handler)
NODES = [("node0", "127.0.0.1", 1), ("node1", "127.0.0.1", 2)]


def pool(max_inflight, nodes=NODES, **kwargs):
    p = G.Pool(nodes, max_inflight, **kwargs)
    for label, _, _ in nodes:
        p._healthy[label] = True
    return p


def wait_for(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return False


def queue(p, user, cls, order, limit=4, want=("node0",), hold=False):
    """Start one waiter on p; it records (user, cls) when admitted."""
    leases = []

    def run():
        lease, _ = p.admit(user, limit, list(want), 5, cls=cls)
        order.append((user, cls))
        if hold:
            leases.append(lease)
        else:
            p.release(lease)

    before = len(p._waiting)
    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    assert wait_for(lambda: len(p._waiting) == before + 1 or order), "waiter never queued"
    return thread, leases


class Classes(unittest.TestCase):
    def test_class_from_headers(self):
        self.assertEqual(G.request_class(None, "lead"), "interactive")
        self.assertEqual(G.request_class("", "worker"), "worker")
        self.assertEqual(G.request_class("Batch", "lead"), "batch")
        self.assertEqual(G.request_class("prefetch", "worker"), "prefetch")
        self.assertEqual(G.request_class("bogus", "worker"), "worker")

    def test_admitted_in_class_order(self):
        p = pool(1)
        holder, _ = p.admit("x", 4, ["node0"], 1)
        order, threads = [], []
        for cls in ("prefetch", "batch", "worker", "interactive"):
            threads.append(queue(p, "u-" + cls, cls, order)[0])
        p.release(holder)
        for thread in threads:
            thread.join(5)
        self.assertEqual([c for _, c in order], ["interactive", "worker", "batch", "prefetch"])

    def test_arrival_order_within_a_class(self):
        p = pool(1)
        holder, _ = p.admit("x", 4, ["node0"], 1)
        order, threads = [], []
        for user in ("a", "b", "c"):
            threads.append(queue(p, user, "batch", order)[0])
        p.release(holder)
        for thread in threads:
            thread.join(5)
        self.assertEqual([u for u, _ in order], ["a", "b", "c"])

    def test_a_request_at_its_user_limit_does_not_block_lower_classes(self):
        p = pool(3)
        mine, _ = p.admit("a", 1, ["node0"], 1)
        order = []
        lead, _ = queue(p, "a", "interactive", order, limit=1, hold=True)
        worker, _ = queue(p, "b", "worker", order, hold=True)
        worker.join(2)
        self.assertEqual(order, [("b", "worker")])
        p.release(mine)
        lead.join(2)
        self.assertEqual(order[-1], ("a", "interactive"))


class Fairness(unittest.TestCase):
    def test_user_holding_none_goes_before_one_holding_a_slot(self):
        p = pool(2)
        alices, _ = p.admit("alice", 4, ["node0"], 1)
        other, _ = p.admit("carol", 4, ["node0"], 1)
        order = []
        first, _ = queue(p, "alice", "interactive", order, hold=True)  # arrives first
        second, _ = queue(p, "bob", "interactive", order, hold=True)
        p.release(other)
        second.join(2)
        self.assertEqual(order, [("bob", "interactive")])
        p.release(alices)
        first.join(2)
        self.assertEqual(order[-1], ("alice", "interactive"))

    def test_fewest_in_flight_first(self):
        p = pool(4)
        held = [p.admit("a", 4, ["node0"], 1)[0] for _ in range(2)]
        held.append(p.admit("b", 4, ["node0"], 1)[0])
        blocker, _ = p.admit("z", 4, ["node0"], 1)
        order, threads = [], []
        threads.append(queue(p, "a", "worker", order)[0])
        threads.append(queue(p, "b", "worker", order)[0])
        threads.append(queue(p, "c", "worker", order)[0])
        p.release(blocker)
        for thread in threads:
            thread.join(5)
        self.assertEqual([u for u, _ in order], ["c", "b", "a"])
        for lease in held:
            p.release(lease)

    def test_class_still_beats_fairness(self):
        p = pool(2)
        mine, _ = p.admit("x", 4, ["node0"], 1)
        blocker, _ = p.admit("z", 4, ["node0"], 1)
        order = []
        fresh, _ = queue(p, "fresh", "worker", order, hold=True)
        busy, _ = queue(p, "x", "interactive", order, hold=True)
        p.release(blocker)
        busy.join(2)
        self.assertEqual(order, [("x", "interactive")])
        p.release(mine)
        fresh.join(2)
        self.assertEqual(order[-1], ("fresh", "worker"))


class Reservation(unittest.TestCase):
    def test_background_never_takes_the_last_slot_from_three_up(self):
        p = pool(3)
        a = p.admit("w", 4, ["node0", "node1"], 1, cls="worker")[0]
        b = p.admit("w", 4, ["node0", "node1"], 1, cls="batch")[0]
        self.assertEqual(p.admit("w", 4, ["node0", "node1"], 0.2, cls="prefetch"), (None, "timeout"))
        lead, _ = p.admit("u", 4, ["node0", "node1"], 1)
        self.assertIsNotNone(lead)
        for lease in (a, b, lead):
            p.release(lease)

    def test_no_reservation_below_three(self):
        p = pool(2)
        a, _ = p.admit("w", 4, ["node0"], 1, role="worker")
        b, _ = p.admit("w", 4, ["node0"], 1, role="worker")
        self.assertIsNotNone(a)
        self.assertIsNotNone(b)
        self.assertEqual(p.snapshot()["workers_inflight"], 2)

    def two_slot(self, first, second):
        p = pool(2)
        a, _ = p.admit("u", 4, ["node0"], 1, cls=first)
        self.assertIsNotNone(a)
        b, reason = p.admit("v", 4, ["node0"], 0.2, cls=second)
        return b, reason

    def test_two_slots_worker_and_worker(self):
        self.assertIsNotNone(self.two_slot("worker", "worker")[0])

    def test_two_slots_batch_and_batch(self):
        self.assertEqual(self.two_slot("batch", "batch"), (None, "timeout"))

    def test_two_slots_batch_and_prefetch(self):
        self.assertEqual(self.two_slot("batch", "prefetch"), (None, "timeout"))
        self.assertEqual(self.two_slot("prefetch", "batch"), (None, "timeout"))

    def test_two_slots_worker_and_batch(self):
        self.assertIsNotNone(self.two_slot("worker", "batch")[0])
        self.assertIsNotNone(self.two_slot("batch", "worker")[0])

    def test_two_slots_bulk_leaves_one_for_interactive(self):
        b, _ = self.two_slot("batch", "interactive")
        self.assertIsNotNone(b)

    def test_bulk_slot_comes_back_on_release(self):
        p = pool(2)
        a, _ = p.admit("u", 4, ["node0"], 1, cls="batch")
        p.release(a)
        self.assertIsNotNone(p.admit("u", 4, ["node0"], 1, cls="prefetch")[0])
        self.assertEqual(p._bulk_inflight, 1)

    def test_single_slot_has_no_reservation(self):
        p = pool(1)
        self.assertIsNotNone(p.admit("w", 4, ["node0"], 1, role="worker")[0])
        self.assertIsNotNone(pool(1).admit("w", 4, ["node0"], 1, cls="prefetch")[0])


class Affinity(unittest.TestCase):
    def test_stream_returns_to_its_slot(self):
        p = pool(4)
        one, _ = p.admit("u", 4, ["node0"], 1, stream="s1")
        self.assertEqual((one.slot, one.assigned), (0, True))
        p.release(one)
        two, _ = p.admit("u", 4, ["node0"], 1, stream="s2")
        self.assertEqual(two.slot, 1)  # the slot handed out longest ago
        again, _ = p.admit("u", 4, ["node0"], 1, stream="s1")
        self.assertEqual(again.slot, 0)
        p.release(two)
        p.release(again)
        self.assertEqual(p.admit("u", 4, ["node0"], 1, stream="s2")[0].slot, 1)

    def test_falls_back_to_another_free_slot(self):
        p = pool(4)
        p.release(p.admit("u", 4, ["node0"], 1, stream="s1")[0])
        squatter, _ = p.admit("v", 4, ["node0"], 1, client_slot=0)
        moved, _ = p.admit("u", 4, ["node0"], 1, stream="s1")
        self.assertEqual((moved.slot, moved.assigned), (1, True))
        self.assertEqual(p._streams["s1"], ("node0", 1))
        p.release(squatter)
        p.release(moved)

    def test_no_slot_when_none_is_certainly_free(self):
        p = pool(4)
        unknown, _ = p.admit("v", 4, ["node0"], 1)  # llama-server chose its slot
        blind, _ = p.admit("u", 4, ["node0"], 1, stream="s1")
        self.assertEqual((blind.slot, blind.assigned), (None, False))
        p.release(unknown)
        p.release(blind)
        full = [p.admit("v", 4, ["node0"], 1, client_slot=s)[0] for s in (0, 1)]
        over, _ = p.admit("u", 4, ["node0"], 1, stream="s1")
        self.assertEqual(over.slot, None)
        for lease in full + [over]:
            p.release(lease)
        self.assertEqual(p._unplaced["node0"], 0)
        self.assertEqual(p._slot_busy["node0"], [0, 0])

    def test_client_slot_is_kept_and_counted(self):
        p = pool(4)
        lease, _ = p.admit("u", 4, ["node0"], 1, stream="s1", client_slot=1)
        self.assertEqual((lease.slot, lease.assigned), (1, False))
        self.assertEqual(p._slot_busy["node0"], [0, 1])
        p.release(lease)
        odd, _ = p.admit("u", 4, ["node0"], 1, client_slot=-1)
        self.assertEqual((odd.slot, odd.assigned), (None, False))
        p.release(odd)

    def test_no_slot_without_affinity_or_stream(self):
        p = pool(4)
        self.assertFalse(p.admit("u", 4, ["node0"], 1, stream="s", affinity=False)[0].assigned)
        self.assertFalse(p.admit("u", 4, ["node0"], 1)[0].assigned)

    def test_stream_prefers_its_node(self):
        p = pool(4)
        p.release(p.admit("u", 4, ["node1"], 1, stream="s1")[0])
        lease, _ = p.admit("u", 4, ["node0", "node1"], 1, stream="s1")
        self.assertEqual((lease.label, lease.slot), ("node1", 0))

    def test_streams_are_lru(self):
        p = pool(4, stream_memory=3)
        for name in ("s1", "s2", "s3"):
            p.release(p.admit("u", 4, ["node0"], 1, stream=name)[0])
        p.release(p.admit("u", 4, ["node0"], 1, stream="s1")[0])  # s1 is fresh again
        p.release(p.admit("u", 4, ["node0"], 1, stream="s4")[0])
        self.assertEqual(list(p._streams), ["s3", "s1", "s4"])

    def test_release_is_idempotent(self):
        p = pool(4)
        lease, _ = p.admit("u", 4, ["node0"], 1, stream="s1")
        p.release(lease, completed=True)
        p.release(lease, completed=True)
        snap = p.snapshot()
        self.assertEqual((snap["inflight"], snap["users"]), (0, {}))
        self.assertEqual(p._slot_busy["node0"], [0, 0])
        self.assertEqual(len(p._durations), 1)


class Status(unittest.TestCase):
    def test_counts_and_estimate(self):
        p = pool(2)
        held = [p.admit(u, 4, ["node0"], 1)[0] for u in ("a", "b")]
        order = []
        queue(p, "a", "interactive", order)
        queue(p, "c", "batch", order)
        p._durations.extend([10.0, 20.0, 30.0])
        status = p.status("a")
        self.assertEqual(status["slots"], 2)
        self.assertEqual(status["inflight"], 2)
        self.assertEqual(status["queued"], {"interactive": 1, "worker": 0, "batch": 1, "prefetch": 0})
        self.assertEqual(status["you"], {"inflight": 1, "queued": 1})
        # median 20 s x (1 queued + this request, no slot free) / 2 slots
        self.assertEqual(status["est_wait_s"], 20.0)
        for lease in held:
            p.release(lease)

    def test_no_wait_with_a_free_slot_and_no_queue(self):
        p = pool(2)
        p._durations.extend([10.0])
        self.assertEqual(p.status("a")["est_wait_s"], 0.0)


def call(method, path, payload=None, key=ALICE, headers=None, timeout=10):
    conn = http.client.HTTPConnection(*GATEWAY.server_address, timeout=timeout)
    body = json.dumps(payload).encode() if payload is not None else None
    sent = {"Authorization": "Bearer " + key} if key else {}
    sent.update(headers or {})
    if body is not None:
        sent.update({"Content-Type": "application/json", "Content-Length": str(len(body))})
    conn.request(method, path, body=body, headers=sent)
    response = conn.getresponse()
    data = response.read()
    conn.close()
    return response.status, data


def chat(content, **extra):
    payload = {"model": G.MODEL, "messages": [{"role": "user", "content": content}]}
    payload.update(extra)
    return payload


class Wire(unittest.TestCase):
    def setUp(self):
        FakeLlama.seen.clear()
        FakeLlama.release.clear()
        self.lines = []
        self._log = G.log
        G.log = self.lines.append
        G.POOL.set_health("node0", True, "upstream-model")
        G.POOL.set_health("node1", True, "upstream-model")

    def tearDown(self):
        FakeLlama.release.set()
        self.assertTrue(wait_for(lambda: G.POOL.snapshot()["inflight"] == 0))
        time.sleep(0.05)  # the log line follows the release
        G.log = self._log
        self.assertEqual(G.POOL._unplaced, {"node0": 0, "node1": 0})
        self.assertEqual(G.POOL._slot_busy, {"node0": [0, 0], "node1": [0, 0]})

    def request_line(self):
        """The request's log line, which is written after the answer is sent."""
        found = lambda: [l for l in self.lines if l.startswith("user=") and " status=" in l]
        self.assertTrue(wait_for(found))
        return found()[-1]

    def test_stream_header_sets_id_slot_and_is_logged_hashed(self):
        status, _ = call("POST", "/v1/node0/chat/completions", chat("hi"),
                         headers={"X-Tellico-Stream": "corpus-7", "X-Tellico-Class": "batch"})
        self.assertEqual(status, 200)
        self.assertIn(FakeLlama.seen[-1]["id_slot"], (0, 1))
        line = self.request_line()
        self.assertNotIn("corpus-7", line)
        tag = hashlib.sha256(b"corpus-7").hexdigest()[:8]
        self.assertIn("class=batch sid=%s slot=" % tag, line)
        self.assertLess(line.index(" out="), line.index(" class="))
        self.assertIn(" stream=0 in=", line)

    def test_no_stream_header_leaves_the_body_alone(self):
        call("POST", "/v1/node0/chat/completions", chat("hi"))
        self.assertNotIn("id_slot", FakeLlama.seen[-1])
        self.assertIn("class=interactive sid=- slot=-", self.request_line())

    def test_client_id_slot_is_untouched(self):
        call("POST", "/v1/node0/chat/completions", chat("hi", id_slot=1),
             headers={"X-Tellico-Stream": "s"})
        self.assertEqual(FakeLlama.seen[-1]["id_slot"], 1)

    def test_upstream_error_releases_the_slot(self):
        status, _ = call("POST", "/v1/node0/chat/completions", chat("error"),
                         headers={"X-Tellico-Stream": "s-err"})
        self.assertEqual(status, 500)

    def test_unreachable_node_releases_the_slot(self):
        old = G.PIN_FALLBACK
        G.PIN_FALLBACK = 0
        try:
            status, _ = call("POST", "/v1/node1/chat/completions", chat("hi"),
                             headers={"X-Tellico-Stream": "s-dead"})
        finally:
            G.PIN_FALLBACK = old
        self.assertEqual(status, 502)

    def test_client_gone_mid_stream_releases_the_slot(self):
        conn = http.client.HTTPConnection(*GATEWAY.server_address, timeout=10)
        body = json.dumps(chat("stream", stream=True)).encode()
        conn.request("POST", "/v1/node0/chat/completions", body=body, headers={
            "Authorization": "Bearer " + ALICE, "Content-Type": "application/json",
            "Content-Length": str(len(body)), "X-Tellico-Stream": "s-gone"})
        response = conn.getresponse()
        response.read1(64)
        self.assertEqual(G.POOL.snapshot()["inflight"], 1)
        conn.sock.shutdown(socket.SHUT_RDWR)
        conn.close()
        self.assertTrue(wait_for(lambda: any("gone=1" in l for l in self.lines), 10))

    def test_status_needs_a_key_and_names_no_one_else(self):
        self.assertEqual(call("GET", "/tellico/status", key=None)[0], 401)
        worker = threading.Thread(target=call, args=("POST", "/v1/node0/chat/completions", chat("hold")),
                                  kwargs={"key": BOB}, daemon=True)
        worker.start()
        self.assertTrue(wait_for(lambda: G.POOL.snapshot()["inflight"] == 1))
        for path in ("/tellico/status", "/v1/tellico/status"):
            status, data = call("GET", path)
            self.assertEqual(status, 200)
            self.assertNotIn(b"bob", data)
            payload = json.loads(data)
            self.assertEqual(set(payload), {"slots", "inflight", "queued", "est_wait_s", "you"})
            self.assertEqual(payload["inflight"], 1)
            self.assertEqual(payload["you"], {"inflight": 0, "queued": 0})
            self.assertEqual(set(payload["queued"]), set(G.CLASSES))
        self.assertEqual(json.loads(call("GET", "/tellico/status", key=BOB)[1])["you"]["inflight"], 1)
        FakeLlama.release.set()
        worker.join(5)


class MaxInflightDefault(unittest.TestCase):
    def load(self, **env):
        env.setdefault("TELLICO_GATEWAY_KEYS", KEYS_PATH)
        return load_gateway("tellico_gateway_default", env)

    def test_single_two_slot_node(self):
        g = self.load(TELLICO_GATEWAY_NODES="node0=127.0.0.1:1")
        self.assertEqual((g.SLOTS, g.MAX_INFLIGHT, g.POOL.max_inflight), (2, 2, 2))

    def test_nodes_times_slots(self):
        g = self.load(TELLICO_GATEWAY_NODES="a=127.0.0.1:1 b=127.0.0.1:2",
                      TELLICO_GATEWAY_SLOTS="3")
        self.assertEqual((g.MAX_INFLIGHT, g.POOL.slots), (6, 3))

    def test_explicit_setting_wins(self):
        g = self.load(TELLICO_GATEWAY_NODES="a=127.0.0.1:1 b=127.0.0.1:2",
                      TELLICO_GATEWAY_MAX_INFLIGHT="3")
        self.assertEqual(g.MAX_INFLIGHT, 3)


if __name__ == "__main__":
    unittest.main()
