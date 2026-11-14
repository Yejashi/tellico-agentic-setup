"""The Claude Code bridge: mcp/tellico_workers_mcp.py over stdio, against a fake opencode-tellico."""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(ROOT, "mcp", "tellico_workers_mcp.py")

# Records its argv, sleeps if asked, and prints `opencode run --format json`
# events: an early message, then a final one whose text is the report.
FAKE = r'''#!/usr/bin/env python3
import json, os, sys, time
log = os.environ["FAKE_LOG"]
with open(log, "a") as f:
    f.write(json.dumps({"argv": sys.argv[1:], "start": time.time()}) + "\n")
brief = sys.argv[-1]
node = sys.argv[1]
if "SLEEP" in brief:
    time.sleep(1.5)
if "CRASH" in brief:
    sys.stderr.write("worker blew up\n")
    sys.exit(3)
session = "ses_fake" + node
for i, s in enumerate(sys.argv):
    if s == "--session":
        session = sys.argv[i + 1]
def ev(kind, message, **part):
    print(json.dumps({"type": kind, "sessionID": session, "part": dict(part, messageID=message)}))
ev("step_start", "m1", type="step-start")
ev("text", "m1", type="text", text="Let me look.")
ev("tool_use", "m1", type="tool", tool="read")
ev("tool_use", "m1", type="tool", tool="edit")
if "SILENT" not in brief:
    ev("text", "m2", type="text", text="## Report")
    ev("text", "m2", type="text", text="done on node " + node)
'''


class Bridge:
    def __init__(self, test):
        self.dir = tempfile.mkdtemp(prefix="tellico-bridge-")
        test.addCleanup(subprocess.run, ["rm", "-rf", self.dir])
        self.fake = os.path.join(self.dir, "opencode-tellico")
        with open(self.fake, "w") as f:
            f.write(FAKE)
        os.chmod(self.fake, 0o755)
        self.log = os.path.join(self.dir, "calls.jsonl")
        env = dict(os.environ, TELLICO_OPENCODE_TELLICO=self.fake, FAKE_LOG=self.log,
                   TELLICO_SAVINGS_AUTO="0")  # Never touch the real savings ledger.
        self.proc = subprocess.Popen([sys.executable, "-I", SERVER], cwd=self.dir, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        test.addCleanup(self.close)
        self.next_id = 0

    def close(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            self.proc.wait(timeout=10)
        self.proc.stdout.close()

    def request(self, method, params=None):
        self.next_id += 1
        self.proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.next_id, "method": method,
                                          "params": params or {}}) + "\n")
        self.proc.stdin.flush()
        while True:
            message = json.loads(self.proc.stdout.readline())
            if message.get("id") == self.next_id:
                return message

    def run(self, **arguments):
        return self.request("tools/call", {"name": "tellico_run", "arguments": arguments})["result"]

    def calls(self):
        with open(self.log) as f:
            return [json.loads(line) for line in f]


class BridgeTest(unittest.TestCase):
    def test_initialize_lists_one_tool_and_carries_the_lead_guidance(self):
        bridge = Bridge(self)
        init = bridge.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}})["result"]
        self.assertEqual(init["protocolVersion"], "2025-06-18")
        self.assertIn("A report is a claim", init["instructions"])
        tools = bridge.request("tools/list")["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], ["tellico_run"])
        self.assertEqual(bridge.request("nope")["error"]["code"], -32601)

    def test_two_tasks_run_concurrently_one_per_worker(self):
        bridge = Bridge(self)
        result = bridge.run(tasks=[{"brief": "SLEEP a"}, {"brief": "SLEEP b"}], think="low")
        self.assertFalse(result["isError"])
        text = result["content"][0]["text"]
        self.assertIn("## worker 0 · session_id ses_fake0 · 2 tool calls", text)
        self.assertIn("done on node 1", text)
        # The report is the final message only, not the narration before it.
        self.assertNotIn("Let me look.", text)
        calls = bridge.calls()
        self.assertEqual(sorted(c["argv"][0] for c in calls), ["0", "1"])
        self.assertLess(abs(calls[0]["start"] - calls[1]["start"]), 1.0)
        argv = next(c["argv"] for c in calls if c["argv"][0] == "1")
        self.assertEqual(argv[:9], ["1", "--no-magic-context", "--think", "low", "run",
                                    "--agent", "tellico-worker-1", "--format", "json"])
        # A brief is never read as a flag.
        self.assertTrue(argv[-1].startswith("Brief from the lead:"))

    def test_a_guessed_field_name_for_the_brief_still_runs(self):
        bridge = Bridge(self)
        self.assertFalse(bridge.run(tasks=[{"prompt": "x"}])["isError"])
        self.assertTrue(bridge.calls()[0]["argv"][-1].endswith("x"))

    def test_a_resumed_session_returns_to_its_worker(self):
        bridge = Bridge(self)
        bridge.run(tasks=[{"brief": "x", "worker": 1}])
        bridge.run(tasks=[{"brief": "follow up", "session_id": "ses_fake1"}])
        last = bridge.calls()[-1]["argv"]
        self.assertEqual(last[0], "1")
        self.assertIn("--session", last)
        self.assertEqual(last[last.index("--session") + 1], "ses_fake1")

    def test_refusals_happen_before_any_worker_starts(self):
        bridge = Bridge(self)
        for arguments in ({"tasks": []},
                          {"tasks": [{"brief": "a"}, {"brief": "b"}, {"brief": "c"}]},
                          {"tasks": [{"brief": "a", "worker": 0}, {"brief": "b", "worker": 0}]},
                          {"tasks": [{"brief": " "}]},
                          {"tasks": [{"brief": "a", "session_id": "ses_x; rm -rf /"}]},
                          {"tasks": [{"brief": "a"}], "think": "high"}):
            self.assertTrue(bridge.run(**arguments)["isError"], arguments)
        self.assertFalse(os.path.exists(bridge.log))

    def test_a_missing_report_and_a_crash_say_what_to_do(self):
        bridge = Bridge(self)
        result = bridge.run(tasks=[{"brief": "SILENT"}, {"brief": "CRASH"}])
        text = result["content"][0]["text"]
        self.assertFalse(result["isError"])  # One worker still finished.
        self.assertIn("No report text. Resume this session_id", text)
        self.assertIn("FAILED: worker blew up", text)
        self.assertTrue(bridge.run(tasks=[{"brief": "CRASH"}])["isError"])


if __name__ == "__main__":
    unittest.main()
