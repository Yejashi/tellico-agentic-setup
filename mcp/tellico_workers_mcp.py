#!/usr/bin/env python3
"""MCP server that lets a Claude Code lead hand bounded tasks to Tellico's Qwen workers.

Standard library only, stdio transport, newline-delimited JSON-RPC 2.0. Each
task runs as `opencode-tellico N run --agent tellico-worker-N --format json`, so
a worker gets exactly the agent, prompt, guards (loop-guard, disk-guard,
secret-guard) and thinking defaults it has under an OpenCode lead; nothing
about the worker is reimplemented here. Claude Code stays the unmodified
binary on the user's own login, and no Anthropic credential ever reaches this
process or the cluster.

One tool call runs a batch of at most one task per worker, concurrently, and
returns when all of them have reported: the same foreground shape the OpenCode
leads use. Claude Code moves a call that outlasts two minutes into a
background task and notifies the lead when it ends, and progress
notifications keep the stdio idle timeout from firing on a long task.
"""

import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time

SERVER_NAME = "tellico-workers"
SERVER_VERSION = "1"
THINK_LEVELS = ("off", "low", "medium", "xhigh")
BRIEF_ALIASES = ("prompt", "task", "description", "instructions")
REPORT_LIMIT = 24000  # characters of report text returned per task
TIMEOUT = int(os.environ.get("TELLICO_WORKER_TIMEOUT", "2700"))
PROGRESS_EVERY = 20.0

INSTRUCTIONS = """\
Call shape: tellico_run(tasks=[{"brief": "...", "worker": 0|1 (optional),
"session_id": "ses_..." (optional, to resume)}], think="low" (optional)).

tellico_run hands tasks to two Qwen3.8-27B workers on Tellico's self-hosted
servers (128k context each, shared with other users). Their tokens are free;
yours are not. Use them for the volume of the work -- locating and summarising
code, reading long files or logs, implementing a decided change, writing tests,
running suites -- and keep the judgment: goals, interfaces, splitting, review.

A worker sees only its brief, so each brief must stand alone: the goal and an
acceptance check the worker can run, the exact paths/functions/lines already
known, the exact write scope and what not to touch, decided interfaces spelled
out, whether it may run checks or Git, and the report you want (outcome,
changed paths, commands with results, unfinished items; paths and line numbers,
not file contents). One coherent objective per brief, smaller than you would
give a strong engineer. Put independent units in the same call, one per
worker; never give two concurrent tasks overlapping write scopes.

A report is a claim: check `git diff --stat`, the hunks that matter and the
acceptance command before accepting it. If a report is missing or cut off,
resume that session asking for the report instead of redoing the work. On a
failure or a question, resume with the missing fact or a narrower task, never
the same brief unchanged.
"""

TOOL = {
    "name": "tellico_run",
    "description": (
        "Run one or two tasks on Tellico's Qwen workers (worker 0 and worker 1, "
        "one per server) in the current project, concurrently, and return each "
        "worker's report with its session_id. Workers share this filesystem, can "
        "read, edit and run commands, and cannot delegate. Pass session_id to "
        "continue a worker's earlier session with a follow-up brief. Long tasks are "
        "normal: the call may run for many minutes."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "tasks": {
                "type": "array",
                "minItems": 1,
                "maxItems": 2,
                "items": {
                    "type": "object",
                    "properties": {
                        "brief": {"type": "string", "description": "Self-contained task brief."},
                        "worker": {"type": "integer", "enum": [0, 1],
                                   "description": "Which worker; default picks a free one."},
                        "session_id": {"type": "string",
                                       "description": "Resume this worker session (from an earlier report)."},
                    },
                    "required": ["brief"],
                    "additionalProperties": False,
                },
            },
            "think": {"type": "string", "enum": list(THINK_LEVELS),
                      "description": "Worker reasoning level; default xhigh (TELLICO_WORKER_THINK)."},
            "cwd": {"type": "string", "description": "Project directory; default the session's."},
        },
        "required": ["tasks"],
        "additionalProperties": False,
    },
    "annotations": {"title": "Tellico workers", "readOnlyHint": False,
                    "destructiveHint": False, "openWorldHint": False},
}

_out_lock = threading.Lock()
_sessions = {}  # session_id -> worker, so a resumed session returns to its node
_active = {}  # request id -> list of Popen
_active_lock = threading.Lock()


def send(message):
    data = json.dumps(message, separators=(",", ":")) + "\n"
    with _out_lock:
        sys.stdout.write(data)
        sys.stdout.flush()


def launcher():
    explicit = os.environ.get("TELLICO_OPENCODE_TELLICO")
    if explicit:
        return explicit
    return shutil.which("opencode-tellico")


def assign_workers(tasks):
    """Fill in worker numbers; raise ValueError on a clash."""
    taken = set()
    for task in tasks:
        worker = task.get("worker")
        if worker is None and task.get("session_id") in _sessions:
            worker = _sessions[task["session_id"]]
        if worker is not None:
            if worker in taken:
                raise ValueError(
                    f"two tasks for worker {worker} in one call; give each worker one task, "
                    "or run the second after the first reports")
            taken.add(worker)
            task["worker"] = worker
    for task in tasks:
        if task.get("worker") is None:
            free = [w for w in (0, 1) if w not in taken]
            task["worker"] = free[0]
            taken.add(free[0])
    return tasks


def parse_events(stdout_text):
    """Return (session_id, report_text, tool_calls, errors) from `opencode run --format json`."""
    session_id = None
    texts = []  # (messageID, text)
    tool_calls = 0
    errors = []
    for line in stdout_text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        session_id = event.get("sessionID") or session_id
        kind = event.get("type")
        part = event.get("part") if isinstance(event.get("part"), dict) else {}
        if kind == "text" and isinstance(part.get("text"), str):
            texts.append((part.get("messageID"), part["text"]))
        elif kind in ("tool_use", "tool") or part.get("type") == "tool":
            tool_calls += 1
            # Text before a tool call is narration ("Let me look."), not a
            # report; a worker that stops after its last call reported nothing.
            texts = []
        elif kind == "error":
            detail = event.get("error")
            errors.append(json.dumps(detail)[:500] if detail is not None else line[:500])
    report = ""
    if texts:
        last = texts[-1][0]
        report = "\n".join(text for message, text in texts if message == last).strip()
    return session_id, report, tool_calls, errors


def run_task(task, think, cwd, request_id):
    command = [launcher(), str(task["worker"]), "--no-magic-context"]
    if think:
        command += ["--think", think]
    command += ["run", "--agent", f"tellico-worker-{task['worker']}", "--format", "json"]
    if task.get("session_id"):
        command += ["--session", task["session_id"]]
    # Never let a brief be read as a flag.
    command.append("Brief from the lead:\n\n" + task["brief"])
    started = time.monotonic()
    try:
        proc = subprocess.Popen(command, cwd=cwd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, start_new_session=True)
    except OSError as exc:
        return {"worker": task["worker"], "ok": False, "error": f"could not start worker: {exc}"}
    with _active_lock:
        _active.setdefault(request_id, []).append(proc)
    timed_out = False
    try:
        out, err = proc.communicate(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        timed_out = True
        stop(proc)
        out, err = proc.communicate()
    finally:
        with _active_lock:
            procs = _active.get(request_id, [])
            if proc in procs:
                procs.remove(proc)
    session_id, report, tool_calls, errors = parse_events(out or "")
    if session_id:
        _sessions[session_id] = task["worker"]
    result = {"worker": task["worker"], "session_id": session_id, "report": report,
              "tool_calls": tool_calls, "seconds": round(time.monotonic() - started),
              "exit": proc.returncode, "ok": proc.returncode == 0 and not timed_out and not errors}
    if timed_out:
        result["error"] = f"stopped after {TIMEOUT}s (TELLICO_WORKER_TIMEOUT)"
    elif errors:
        result["error"] = "; ".join(errors)
    elif proc.returncode != 0:
        result["error"] = (err or "").strip()[-1500:] or f"exit {proc.returncode}"
    return result


def stop(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass


def format_result(result):
    head = f"## worker {result['worker']}"
    if result.get("session_id"):
        head += f" · session_id {result['session_id']}"
    if "seconds" in result:
        head += f" · {result['tool_calls']} tool calls · {result['seconds']}s"
    lines = [head]
    if result.get("error"):
        lines.append(f"FAILED: {result['error']}")
    report = result.get("report") or ""
    if len(report) > REPORT_LIMIT:
        report = report[:REPORT_LIMIT] + f"\n[report cut at {REPORT_LIMIT} characters]"
    if report:
        lines.append(report)
    elif result.get("session_id"):
        lines.append("No report text. Resume this session_id and ask for the report "
                     "before redoing anything; check `git diff` for what it changed.")
    return "\n\n".join(lines)


def call_tool(request_id, params):
    if params.get("name") != TOOL["name"]:
        raise LookupError(f"unknown tool {params.get('name')!r}")
    args = params.get("arguments") or {}
    tasks = args.get("tasks")
    if not isinstance(tasks, list) or not 1 <= len(tasks) <= 2:
        return error_result("tasks must be a list of one or two tasks")
    clean = []
    for task in tasks:
        # Claude Code may load this tool's schema lazily, so a first call can
        # guess the field name; take the obvious synonyms rather than fail it.
        if isinstance(task, dict) and "brief" not in task:
            for alias in BRIEF_ALIASES:
                if isinstance(task.get(alias), str):
                    task = dict(task, brief=task[alias])
                    break
        if not isinstance(task, dict) or not isinstance(task.get("brief"), str) or not task["brief"].strip():
            return error_result("every task needs a non-empty brief")
        worker = task.get("worker")
        if worker is not None and worker not in (0, 1):
            return error_result("worker must be 0 or 1")
        session_id = task.get("session_id")
        if session_id is not None and (not isinstance(session_id, str) or not session_id.startswith("ses_")
                                       or not session_id.replace("_", "").isalnum()):
            return error_result("session_id must be a worker session id such as ses_...")
        clean.append({"brief": task["brief"], "worker": worker, "session_id": session_id})
    think = args.get("think")
    if think is not None and think not in THINK_LEVELS:
        return error_result("think must be one of " + ", ".join(THINK_LEVELS))
    cwd = args.get("cwd") or os.getcwd()
    if not os.path.isdir(cwd):
        return error_result(f"cwd {cwd!r} is not a directory")
    if not launcher():
        return error_result("opencode-tellico is not on PATH; run install.sh from tellico-agentic-setup")
    try:
        assign_workers(clean)
    except ValueError as exc:
        return error_result(str(exc))

    token = ((params.get("_meta") or {}).get("progressToken"))
    results = [None] * len(clean)
    started = time.monotonic()

    threads = []
    for index, task in enumerate(clean):
        def work(i=index, t=task):
            results[i] = run_task(t, think, cwd, request_id)
        thread = threading.Thread(target=work, daemon=True)
        thread.start()
        threads.append(thread)
    tick = 0
    while True:
        alive = [thread for thread in threads if thread.is_alive()]
        if not alive:
            break
        alive[0].join(timeout=PROGRESS_EVERY)
        if token is not None and any(thread.is_alive() for thread in threads):
            tick += 1
            done = sum(1 for r in results if r is not None)
            send({"jsonrpc": "2.0", "method": "notifications/progress",
                  "params": {"progressToken": token, "progress": tick,
                             "message": f"{done}/{len(clean)} workers reported, "
                                        f"{round(time.monotonic() - started)}s"}})
    text = "\n\n".join(format_result(r) for r in results)
    return {"content": [{"type": "text", "text": text}],
            "isError": not any(r.get("ok") for r in results)}


def error_result(message):
    return {"content": [{"type": "text", "text": message}], "isError": True}


def refresh_savings_ledger():
    """Bring tellico-savings' ledger up to date in the background.

    Each Claude/Codex lead session starts this server, so the ledger keeps
    sessions whose transcripts the tools later prune. Best effort: it runs
    detached at low priority and nothing here waits for it or reports it."""
    if os.environ.get("TELLICO_SAVINGS_AUTO", "1") == "0":
        return
    script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                          "savings", "tellico_savings.py")
    if not os.path.exists(script):
        return
    try:
        subprocess.Popen(["nice", "-n", "10", sys.executable, "-I", script, "--update-only"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        pass


def handle(message):
    method = message.get("method")
    request_id = message.get("id")
    params = message.get("params") or {}
    if method == "notifications/cancelled":
        with _active_lock:
            procs = list(_active.get(params.get("requestId"), []))
        for proc in procs:
            stop(proc)
        return
    if request_id is None:
        return  # Other notifications need no answer.
    try:
        if method == "initialize":
            refresh_savings_ledger()
            result = {"protocolVersion": params.get("protocolVersion") or "2025-06-18",
                      "capabilities": {"tools": {"listChanged": False}},
                      "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                      "instructions": INSTRUCTIONS}
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": [TOOL]}
        elif method == "tools/call":
            result = call_tool(request_id, params)
        else:
            send({"jsonrpc": "2.0", "id": request_id,
                  "error": {"code": -32601, "message": f"method not found: {method}"}})
            return
        send({"jsonrpc": "2.0", "id": request_id, "result": result})
    except LookupError as exc:
        send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32602, "message": str(exc)}})
    except Exception as exc:  # A bug here must not take the lead's session down.
        send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32603, "message": repr(exc)}})


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
            continue
        if not isinstance(message, dict):
            continue
        if message.get("method") == "tools/call":
            # Long-running: keep reading so pings and cancellations still arrive.
            threading.Thread(target=handle, args=(message,), daemon=True).start()
        else:
            handle(message)
    with _active_lock:
        procs = [p for group in _active.values() for p in group]
    for proc in procs:
        stop(proc)


if __name__ == "__main__":
    main()
