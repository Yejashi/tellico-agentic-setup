"""tellico-savings against synthetic Claude, Codex and OpenCode records."""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "savings", "tellico_savings.py")
NOW = int(time.time() * 1000) - 3600 * 1000  # An hour ago, so "today" in any zone that matters.
ISO = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(NOW / 1000))

PRICES = {
    "anthropic": {"models": {"claude-sonnet-5-5": {"cost": {"input": 2, "output": 10, "cache_read": 0.1, "cache_write": 2.5}}}},
    "openai": {"models": {"gpt-6.1-terra": {"cost": {"input": 1, "output": 5, "cache_read": 0.05, "cache_write": 1.25}}}},
}


def jsonl(path, entries):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        for entry in entries:
            f.write(json.dumps(entry) + "\n")


def claude_usage(mid, **usage):
    return {"type": "assistant", "timestamp": ISO, "sessionId": "lead",
            "message": {"id": mid, "model": "claude-sonnet-5-5", "usage": usage, "content": []}}


class Fixture:
    def __init__(self, test):
        self.dir = tempfile.mkdtemp(prefix="tellico-savings-")
        test.addCleanup(subprocess.run, ["rm", "-rf", self.dir])
        d = self.dir
        self.claude = os.path.join(d, "claude")
        usage = dict(input_tokens=1000, cache_read_input_tokens=10000, cache_creation_input_tokens=2000, output_tokens=500)
        # A claude-tellico session: the bridge server was loaded. One API
        # response spread over two lines must be counted once.
        jsonl(os.path.join(self.claude, "proj", "lead.jsonl"), [
            {"type": "attachment", "sessionId": "lead",
             "attachment": {"type": "mcp_instructions_delta", "addedNames": ["tellico-workers"]}},
            claude_usage("msg_1", **usage), claude_usage("msg_1", **usage),
            {"type": "user", "timestamp": ISO, "message": {"content": [
                {"type": "tool_result", "content": "## worker 0 · session_id ses_workerclaude0001"}]}},
        ])
        # Editing this repository mentions every name without being a lead.
        jsonl(os.path.join(self.claude, "proj", "dev.jsonl"), [
            {"type": "user", "timestamp": ISO, "message": {"content": "tellico-workers tellico_run # Tellico frontier mode"}},
            dict(claude_usage("msg_dev", input_tokens=9_000_000, output_tokens=9_000_000), sessionId="dev"),
        ])
        jsonl(os.path.join(d, "codex", "2026", "11", "14", "rollout-a.jsonl"), [
            {"type": "session_meta", "payload": {"id": "codexlead"}},
            {"type": "response_item", "payload": {"type": "message", "role": "developer",
                                                  "content": [{"type": "input_text", "text": "# Tellico frontier mode\n..."}]}},
            {"type": "turn_context", "payload": {"model": "gpt-6.1-terra"}},
            {"type": "event_msg", "timestamp": ISO, "payload": {"type": "token_count", "info": {"total_token_usage": {
                "input_tokens": 10000, "cached_input_tokens": 8000, "output_tokens": 100}}}},
            {"type": "event_msg", "timestamp": ISO, "payload": {"type": "token_count", "info": {"total_token_usage": {
                "input_tokens": 25000, "cached_input_tokens": 20000, "output_tokens": 300}}}},
            {"type": "response_item", "payload": {"type": "function_call_output", "output": "session_id ses_workercodex00001"}},
        ])
        self.db = os.path.join(d, "opencode.db")
        db = sqlite3.connect(self.db)
        db.execute("create table session_v2 (id text, parent_id text, agent text, model text, time_created int,"
                   " time_updated int, tokens_input int, tokens_output int, tokens_reasoning int,"
                   " tokens_cache_read int, tokens_cache_write int)")
        db.execute("create table session_message (id text, session_id text, type text, time_created int, data text)")
        q = "insert into session_v2 values (?,?,?,?,?,?,?,?,?,?,?)"
        qwen = json.dumps({"id": "qwen3.8-27b-gsq-iq3s", "providerID": "tellico-0-worker"})
        db.execute(q, ("ses_workerclaude0001", None, "tellico-worker-0", qwen, NOW, NOW + 120000, 100, 200, 50, 5000, 0))
        db.execute(q, ("ses_workercodex00001", None, "tellico-worker-1", qwen, NOW, NOW + 60000, 1000, 1000, 0, 0, 0))
        db.execute(q, ("ses_workerloose00001", None, "tellico-worker-1", qwen, NOW, NOW, 7000, 7000, 0, 0, 0))
        sonnet = json.dumps({"id": "claude-sonnet-5-5", "providerID": "anthropic"})
        db.execute(q, ("ses_frontierlead0001", None, "frontier-tellico", sonnet, NOW, NOW, 300, 100, 0, 1000, 0))
        db.execute(q, ("ses_workeroc00000001", "ses_frontierlead0001", "tellico-worker-0", qwen, NOW, NOW, 500, 500, 0, 0, 0))
        db.execute(q, ("ses_locallead0000001", None, "build-tellico-1",
                       json.dumps({"id": "qwen3.8-27b-gsq-iq3s", "providerID": "tellico-1"}), NOW, NOW, 1000, 0, 0, 0, 0))
        db.execute("insert into session_message values (?,?,?,?,?)", ("m1", "ses_frontierlead0001", "assistant", NOW, json.dumps({
            "time": {"created": NOW}, "model": {"id": "claude-sonnet-5-5", "providerID": "anthropic"},
            "tokens": {"input": 300, "output": 100, "reasoning": 0, "cache": {"read": 1000, "write": 0}}})))
        # OpenCode 2.2.5 leaves session_v2.agent empty for a session opened on
        # the default agent (opencode-tellico --frontier); its messages name it.
        terra = json.dumps({"id": "gpt-6.1-terra", "providerID": "openai"})
        db.execute(q, ("ses_nullagentlead001", None, None, terra, NOW, NOW, 1000, 100, 0, 0, 0))
        db.execute(q, ("ses_workernull000001", "ses_nullagentlead001", "tellico-worker-1", qwen, NOW, NOW, 2000, 0, 0, 0, 0))
        db.execute("insert into session_message values (?,?,?,?,?)", ("m2", "ses_nullagentlead001", "assistant", NOW, json.dumps({
            "time": {"created": NOW}, "agent": "frontier-tellico", "model": {"id": "gpt-6.1-terra", "providerID": "openai"},
            "tokens": {"input": 1000, "output": 100, "reasoning": 0, "cache": {"read": 0, "write": 0}}})))
        # Ordinary OpenCode on the same provider, no Tellico worker: not a lead.
        db.execute(q, ("ses_plainbuild000001", None, "build", terra, NOW, NOW, 9_000_000, 9_000_000, 0, 0, 0))
        db.execute("insert into session_message values (?,?,?,?,?)", ("m3", "ses_plainbuild000001", "assistant", NOW, json.dumps({
            "time": {"created": NOW}, "agent": "build", "model": {"id": "gpt-6.1-terra", "providerID": "openai"},
            "tokens": {"input": 9_000_000, "output": 9_000_000, "reasoning": 0, "cache": {"read": 0, "write": 0}}})))
        db.commit()
        db.close()
        prices = os.path.join(d, "prices.json")
        with open(prices, "w") as f:
            json.dump(PRICES, f)
        self.ledger = os.path.join(d, "state", "ledger.json")
        self.env = dict(os.environ, HOME=d, TELLICO_PRICES=prices, TELLICO_SAVINGS_CLAUDE_DIR=self.claude,
                        TELLICO_SAVINGS_CODEX_DIR=os.path.join(d, "codex"), TELLICO_SAVINGS_OPENCODE_DB=self.db,
                        TELLICO_SAVINGS_LEDGER=self.ledger, XDG_STATE_HOME=os.path.join(d, "state"),
                        XDG_CACHE_HOME=os.path.join(d, "cache"))

    def run(self, *args):
        result = subprocess.run([sys.executable, "-I", SCRIPT, *args], env=self.env,
                                capture_output=True, text=True, timeout=60)
        if result.returncode != 0:
            raise AssertionError(result.stderr)
        return result.stdout


class SavingsTest(unittest.TestCase):
    def test_actual_spend_and_savings_follow_the_leads_prices(self):
        f = Fixture(self)
        s = json.loads(f.run("30d", "--json", "--no-fetch"))
        # Claude: 1000*2 + 10000*0.1 + 2000*2.5 + 500*10 = 13000 per million.
        # Codex: (25000-20000)*1 + 20000*0.05 + 300*5 = 7500. OpenCode: 1700,
        # and the agent-less Terra lead 1000*1 + 100*5 = 1500.
        self.assertAlmostEqual(s["actual"], 0.0237, places=6)
        # Workers at their lead's prices: 3200 (Sonnet) + 6000 (Terra) +
        # 6000 (Sonnet) + 2000 (Terra).
        self.assertAlmostEqual(s["saved"], 0.0172, places=6)
        self.assertAlmostEqual(s["frontier_only"], 0.0409, places=6)
        self.assertEqual(s["lead_sessions"], 4)  # Not the plain OpenAI session.
        self.assertEqual(s["worker_tasks"], 4)  # The loose worker is not a saving.
        self.assertGreater(s["local_value"], 0)
        self.assertEqual(s["unpriced"], [])

    def test_the_ledger_keeps_a_session_whose_transcript_is_gone(self):
        f = Fixture(self)
        f.run("--update-only", "--no-fetch")
        os.remove(os.path.join(f.claude, "proj", "lead.jsonl"))
        s = json.loads(f.run("30d", "--json", "--no-fetch"))
        self.assertAlmostEqual(s["actual"], 0.0237, places=6)
        self.assertEqual(s["lead_sessions"], 4)

    def test_text_report_and_dashboard(self):
        f = Fixture(self)
        page = os.path.join(f.dir, "savings.html")
        text = f.run("7d", "--no-fetch", "--html", page)
        self.assertIn("Saved by the Qwen workers", text)
        self.assertIn("no frontier lead found: 1", text)
        with open(page) as handle:
            html = handle.read()
        self.assertIn("<svg", html)
        self.assertIn("Frontier lead savings", html)
        self.assertNotIn("__", html.replace("__init__", ""))  # Every placeholder filled.


if __name__ == "__main__":
    unittest.main()


class PushTest(unittest.TestCase):
    """tellico-savings pushing to a real relay, in-process, with a temporary key."""

    def setUp(self):
        import hashlib
        import threading
        from http.server import ThreadingHTTPServer
        sys.path.insert(0, os.path.join(ROOT, "relay"))
        import tellico_relay as relay
        self.relay_module = relay
        self.f = Fixture(self)
        keys = os.path.join(self.f.dir, "keys")
        with open(keys, "w") as handle:
            handle.write("%s alice 4\n" % hashlib.sha256(b"sk-alice").hexdigest())
        self.usage_db = os.path.join(self.f.dir, "usage.db")
        self.relay = relay.Relay(relay.Keys(keys), relay.Tokens(os.path.join(self.f.dir, "tokens")), None,
                                 usage=relay.UsageStore(self.usage_db))
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.make_handler(self.relay))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.relay.usage.close)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        config = os.path.join(self.f.dir, ".config", "tellico-qwen")
        os.makedirs(config)
        with open(os.path.join(config, "client.env"), "w") as handle:
            handle.write("TELLICO_MODE='gateway'\nTELLICO_GATEWAY_URL='http://127.0.0.1:%d/v1'\n"
                         % self.server.server_address[1])
        with open(os.path.join(config, "api-key"), "w") as handle:
            handle.write("sk-alice\n")
        self.f.env.update(XDG_CONFIG_HOME=os.path.join(self.f.dir, ".config"), TELLICO_DEVICE="laptop")

    def rows(self):
        db = sqlite3.connect(self.usage_db)
        try:
            return db.execute("select user, device, kind, harness, model, cost, lead from frontier_usage").fetchall()
        finally:
            db.close()

    def test_rows_reach_the_relay_once_and_carry_no_raw_ids(self):
        out = self.f.run("30d", "--no-fetch")
        self.assertIn("as laptop", out)
        rows = self.rows()
        self.assertEqual({r[0] for r in rows}, {"alice"})
        self.assertEqual({r[1] for r in rows}, {"laptop"})
        leads = [r for r in rows if r[2] == "lead"]
        self.assertAlmostEqual(sum(r[5] for r in leads), 0.0237, places=6)
        with open(self.usage_db, "rb") as handle:
            raw = handle.read()
        self.assertNotIn(b"ses_", raw)  # Session ids arrive hashed.
        # Nothing changed, so nothing is resent.
        self.assertIn("nothing new to push", self.f.run("30d", "--no-fetch"))

    def test_a_wrong_key_or_a_bad_row_is_refused(self):
        with open(os.path.join(self.f.dir, ".config", "tellico-qwen", "api-key"), "w") as handle:
            handle.write("sk-nobody\n")
        self.assertIn("failed", self.f.run("30d", "--no-fetch"))
        self.assertFalse(os.path.exists(self.usage_db) and self.rows())
        stored, rejected = self.relay.usage.put("alice", "laptop", [
            {"key": "ab" * 8, "kind": "lead", "day": "2026-11-14", "cost": 1},
            {"key": "../etc", "kind": "lead", "day": "2026-11-14"},
            {"key": "cd" * 8, "kind": "lead", "day": "2026-11-14", "model": "<script>"},
            {"key": "ef" * 8, "kind": "lead", "day": "2026-11-14", "input": -5},
            {"key": "01" * 8, "kind": "bogus", "day": "2026-11-14"}])
        self.assertEqual((stored, rejected), (1, 4))


class DashboardTest(unittest.TestCase):
    """The Grafana dashboard's SQL runs against the relay's real schema."""

    def test_every_panel_and_variable_query_runs(self):
        sys.path.insert(0, os.path.join(ROOT, "relay"))
        import tellico_relay as relay
        built = subprocess.run([sys.executable, "-I", os.path.join(ROOT, "dashboard/grafana/build_savings_dashboard.py")],
                               capture_output=True, text=True, check=True).stdout.strip()
        with open(built) as handle:
            dashboard = json.load(handle)
        db = sqlite3.connect(":memory:")
        db.executescript(relay.USAGE_SCHEMA)
        db.execute("insert into frontier_usage values ('alice','laptop','ab12cd34','lead','Codex','openai/x',"
                   "'openai/x','2026-11-14',1794614400,1,2,3,4,0.5,0,null,0)")
        queries = [t["rawQueryText"] for p in dashboard["panels"] for t in p.get("targets", [])]
        queries += [v["query"]["rawQueryText"] for v in dashboard["templating"]["list"]]
        self.assertGreater(len(queries), 8)
        for sql in queries:
            sql = (sql.replace("$__from", "0").replace("$__to", "99999999999000")
                   .replace("${user:singlequote}", "'alice'").replace("${device:singlequote}", "'laptop'"))
            db.execute(sql).fetchall()
        db.close()
