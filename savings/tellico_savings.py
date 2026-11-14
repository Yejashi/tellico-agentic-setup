#!/usr/bin/env python3
"""What the frontier lead cost, and what the same work would have cost on the
frontier model alone.

Standard library only. Reads what the tools already record -- Claude Code
transcripts, Codex rollouts and OpenCode's database -- and keeps a ledger, so
the history outlives those sources (Claude Code prunes old transcripts).

The estimate: a frontier-lead session's actual cost is its own tokens at its
model's list price. Had the frontier model done everything, it would also have
read and written the workers' tokens, so the all-frontier estimate is that
plus the workers' tokens at the same model's prices; the saving is the
difference. The workers' cached/uncached split is kept, so caching is
credited as the frontier model would have cached. It is an estimate: the
frontier model would not have taken exactly the workers' steps, tokenizers
differ, and a session's coordination overhead is counted as spent in both.
Dollars are list prices; on a Claude or ChatGPT plan read them as plan usage.
"""

import argparse
import datetime as dt
import hashlib
import html
import json
import os
import re
import socket
import sqlite3
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

HOME = Path.home()
ENV = os.environ


def env_path(name, default):
    value = ENV.get(name)
    return Path(value).expanduser() if value else default


CLAUDE_DIR = env_path("TELLICO_SAVINGS_CLAUDE_DIR",
                      env_path("CLAUDE_CONFIG_DIR", HOME / ".claude") / "projects")
CODEX_DIR = env_path("TELLICO_SAVINGS_CODEX_DIR", env_path("CODEX_HOME", HOME / ".codex") / "sessions")
DATA_HOME = env_path("XDG_DATA_HOME", HOME / ".local" / "share")
OPENCODE_DB = env_path("TELLICO_SAVINGS_OPENCODE_DB", DATA_HOME / "opencode" / "opencode.db")
STATE_DIR = env_path("XDG_STATE_HOME", HOME / ".local" / "state") / "tellico-qwen"
LEDGER = env_path("TELLICO_SAVINGS_LEDGER", STATE_DIR / "savings-ledger.json")
CACHE = env_path("XDG_CACHE_HOME", HOME / ".cache") / "tellico-qwen" / "models-dev.json"
CATALOG_URL = "https://models.dev/api.json"
CONFIG_DIR = env_path("XDG_CONFIG_HOME", HOME / ".config") / "tellico-qwen"
PUSHED = env_path("TELLICO_SAVINGS_PUSHED", STATE_DIR / "savings-pushed.json")
PUSH_BATCH = 1000
DEFAULT_REFERENCE = "openai/gpt-6.1-terra"

# Used when models.dev is unreachable and nothing is cached. USD per million
# tokens, from models.dev on 2026-11-14.
FALLBACK_PRICES = {
    "anthropic/claude-sonnet-5-5": {"input": 2, "output": 10, "cache_read": 0.1, "cache_write": 2.5},
    "anthropic/claude-opus-5-5": {"input": 4, "output": 20, "cache_read": 0.2, "cache_write": 5},
    "anthropic/claude-haiku-5-5": {"input": 0.1, "output": 0.5, "cache_read": 0.01, "cache_write": 0.125},
    "openai/gpt-6.1-terra": {"input": 1, "output": 5, "cache_read": 0.05, "cache_write": 1.25},
    "openai/gpt-6.1-sol": {"input": 2, "output": 10, "cache_read": 0.1, "cache_write": 2.5},
    "openai/gpt-6-sol": {"input": 2, "output": 10, "cache_read": 0.2, "cache_write": 2.5},
    "openai/gpt-5.6-terra": {"input": 2, "output": 12, "cache_read": 0.2, "cache_write": 2.5},
    "openai/gpt-5.6-sol": {"input": 4, "output": 20, "cache_read": 0.4, "cache_write": 5},
}

WORKER_AGENT = re.compile(r"^tellico-worker-[01]$")
LOCAL_LEAD_AGENT = re.compile(r"^(build|orchestrate)-tellico-[01]$")
SESSION_ID = re.compile(r"\bses_[A-Za-z0-9]{12,}\b")
BRIDGE_TOOL = "tellico_run"
BRIDGE_SERVER = "tellico-workers"
# claude-tellico and codex-tellico (removed 2026-11-14) led from Claude Code
# and Codex through an MCP bridge; their sessions are still recognised, so
# history recorded before the switch keeps counting.
LEAD_PROMPT = "# Tellico frontier mode"  # First line of their lead prompt.


def mentions(value, needle):
    return needle in json.dumps(value) if value is not None else False


def is_claude_lead(entry):
    """A claude-tellico session: the bridge server was loaded, or called.

    Structural, not a text search: a transcript that merely discusses the
    bridge (editing this repository, say) mentions its names too."""
    attachment = entry.get("attachment")
    if isinstance(attachment, dict) and attachment.get("type") == "mcp_instructions_delta":
        return BRIDGE_SERVER in (attachment.get("addedNames") or [])
    message = entry.get("message") or {}
    if entry.get("type") == "assistant":
        for part in message.get("content") or []:
            if isinstance(part, dict) and part.get("type") == "tool_use" and \
                    part.get("name") == f"mcp__{BRIDGE_SERVER}__{BRIDGE_TOOL}":
                return True
    if message.get("role") == "system" and entry.get("type", "").startswith("api-request"):
        return mentions(message.get("content"), LEAD_PROMPT)
    return False


def is_codex_lead(entry):
    payload = entry.get("payload") or {}
    if payload.get("type") == "message" and payload.get("role") == "developer":
        return mentions(payload.get("content"), LEAD_PROMPT)
    item = payload.get("item") or {}
    return item.get("type") == "McpToolCall" and item.get("server") == BRIDGE_SERVER


def zero():
    return {"input": 0, "cache_read": 0, "cache_write": 0, "output": 0}


def add(a, b):
    for k in a:
        a[k] += int(b.get(k) or 0)
    return a


def day_of(ms):
    return dt.datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d")


def parse_iso(text):
    try:
        return int(dt.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000)
    except (AttributeError, ValueError):
        return None


# ---------------------------------------------------------------- prices

def load_catalog(fetch=True):
    path = Path(ENV["TELLICO_PRICES"]) if ENV.get("TELLICO_PRICES") else CACHE
    if not ENV.get("TELLICO_PRICES") and fetch:
        stale = not path.exists() or time.time() - path.stat().st_mtime > 86400
        if stale:
            try:
                with urllib.request.urlopen(CATALOG_URL, timeout=10) as response:
                    data = response.read()
                json.loads(data)
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                tmp.write_bytes(data)
                tmp.replace(path)
            except Exception:
                pass  # Use the cached copy, or the fallback table.
    try:
        return json.loads(path.read_text())
    except Exception:
        return {}


class Prices:
    def __init__(self, catalog):
        self.catalog = catalog
        self.missing = set()

    def get(self, model):
        provider, _, model_id = model.partition("/")
        cost = (((self.catalog.get(provider) or {}).get("models") or {}).get(model_id) or {}).get("cost")
        if not cost:
            cost = FALLBACK_PRICES.get(model)
        if not cost:
            self.missing.add(model)
            return None
        return cost

    def cost(self, usage, model):
        price = self.get(model)
        if price is None:
            return 0.0
        inp = float(price.get("input") or 0)
        cached = float(price.get("cache_read") if price.get("cache_read") is not None else inp)
        written = float(price.get("cache_write") if price.get("cache_write") is not None else inp)
        return (usage["input"] * inp + usage["cache_read"] * cached
                + usage["cache_write"] * written + usage["output"] * float(price.get("output") or 0)) / 1e6


# ---------------------------------------------------------------- sources

def claude_model(name):
    if not name or name.startswith("<"):
        return None
    return name if "/" in name else "anthropic/" + name


def scan_claude(since_ms):
    """Claude Code sessions that used the bridge: per-day usage and worker ids."""
    leads = []
    if not CLAUDE_DIR.is_dir():
        return leads
    for path in CLAUDE_DIR.rglob("*.jsonl"):
        try:
            if path.stat().st_mtime * 1000 < since_ms:
                continue
            text = path.read_text(errors="replace")
        except OSError:
            continue
        if BRIDGE_SERVER not in text:
            continue  # Cheap pre-filter; is_claude_lead decides.
        seen, days, models = set(), {}, {}
        session, lead = None, False
        for line in text.splitlines():
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            session = session or entry.get("sessionId")
            lead = lead or is_claude_lead(entry)
            message = entry.get("message") or {}
            usage = message.get("usage")
            if entry.get("type") != "assistant" or not isinstance(usage, dict):
                continue
            key = message.get("id") or entry.get("uuid")
            if key in seen:
                continue  # One API response is split across several lines.
            seen.add(key)
            model = claude_model(message.get("model"))
            stamp = parse_iso(entry.get("timestamp") or "")
            if not model or stamp is None:
                continue
            models[model] = models.get(model, 0) + 1
            add(days.setdefault((day_of(stamp), model), zero()), {
                "input": usage.get("input_tokens"),
                "cache_read": usage.get("cache_read_input_tokens"),
                "cache_write": usage.get("cache_creation_input_tokens"),
                "output": usage.get("output_tokens")})
        if lead and days:
            leads.append({"id": "claude:" + (session or path.stem), "harness": "Claude Code",
                          "days": days, "model": max(models, key=models.get),
                          "workers": set(SESSION_ID.findall(text))})
    return leads


def scan_codex(since_ms):
    leads = []
    if not CODEX_DIR.is_dir():
        return leads
    for path in CODEX_DIR.rglob("rollout-*.jsonl"):
        try:
            if path.stat().st_mtime * 1000 < since_ms:
                continue
            text = path.read_text(errors="replace")
        except OSError:
            continue
        if BRIDGE_TOOL not in text and LEAD_PROMPT not in text:
            continue
        days, model, previous, session, lead = {}, None, None, path.stem, False
        for line in text.splitlines():
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            lead = lead or is_codex_lead(entry)
            payload = entry.get("payload") or {}
            if entry.get("type") == "session_meta":
                session = payload.get("id") or session
            if entry.get("type") == "turn_context" and payload.get("model"):
                model = "openai/" + payload["model"]
            if payload.get("type") != "token_count":
                continue
            total = ((payload.get("info") or {}).get("total_token_usage")) or {}
            stamp = parse_iso(entry.get("timestamp") or "")
            if not total or stamp is None or not model:
                continue
            # Totals are cumulative; the step is the difference. input_tokens
            # includes the cached part, output_tokens includes reasoning.
            now = {k: int(total.get(k) or 0) for k in
                   ("input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens")}
            step = {k: now[k] - (previous or {}).get(k, 0) for k in now}
            previous = now
            if any(v < 0 for v in step.values()):
                step = now  # A reset; count from here.
            add(days.setdefault((day_of(stamp), model), zero()), {
                "input": step["input_tokens"] - step["cached_input_tokens"] - step["cache_write_input_tokens"],
                "cache_read": step["cached_input_tokens"],
                "cache_write": step["cache_write_input_tokens"],
                "output": step["output_tokens"]})
        if lead and days:
            leads.append({"id": "codex:" + session, "harness": "Codex", "days": days, "model": model,
                          "workers": set(SESSION_ID.findall(text))})
    return leads


def opencode_rows(since_ms):
    if not OPENCODE_DB.exists():
        return [], {}
    try:
        db = sqlite3.connect(f"file:{OPENCODE_DB}?mode=ro", uri=True, timeout=5)
        rows = db.execute(
            "select id, parent_id, agent, model, time_created, time_updated, tokens_input, tokens_output,"
            " tokens_reasoning, tokens_cache_read, tokens_cache_write from session_v2"
            " where time_created >= ?", (since_ms - 2 * 86400000,)).fetchall()
        # Per-message usage for leads, so a long session is spread over its days.
        messages = {}
        for session_id, data in db.execute(
                "select session_id, data from session_message where type = 'assistant' and time_created >= ?",
                (since_ms,)):
            messages.setdefault(session_id, []).append(data)
        db.close()
    except sqlite3.Error:
        return [], {}
    return rows, messages


def model_ref(raw):
    try:
        model = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return None
    if isinstance(model, dict) and model.get("providerID") and model.get("id"):
        return f"{model['providerID']}/{model['id']}"
    return None


def session_usage(row):
    return {"input": row[6] or 0, "output": (row[7] or 0) + (row[8] or 0),
            "cache_read": row[9] or 0, "cache_write": row[10] or 0}


# ---------------------------------------------------------------- ledger

def build_records(since_ms, prices, reference):
    """Ledger records, one per (session, day, model)."""
    records = {}
    rows, messages = opencode_rows(since_ms)
    sessions = {row[0]: row for row in rows}
    workers = {sid: row for sid, row in sessions.items() if WORKER_AGENT.match(row[2] or "")}
    claimed = {}

    def put(kind, sid, harness, model, day, usage, priced_at, lead=None, minutes=0.0):
        key = f"{kind}|{sid}|{day}|{model}"
        records[key] = {"kind": kind, "id": sid, "harness": harness, "model": model, "day": day,
                        "usage": usage, "priced_at": priced_at, "lead": lead,
                        "cost": round(prices.cost(usage, priced_at), 6), "minutes": round(minutes, 2)}

    leads = scan_claude(since_ms) + scan_codex(since_ms)
    parents = {w[1] for w in workers.values() if w[1]}
    for row in rows:
        agent, model = row[2] or "", model_ref(row[3])
        hosted = model and not model.startswith("tellico-")
        # OpenCode 2.2.5 leaves session_v2.agent empty for a session that
        # opened on the default agent (opencode-tellico --frontier), while
        # each assistant message still names it, so the messages decide too.
        # A hosted "build" session (t3code's frontier instance) counts only
        # if it dispatched a Tellico worker, so ordinary OpenCode use on the
        # same provider is never mistaken for a frontier lead.
        said = set()
        for data in messages.get(row[0], []):
            try:
                said.add(json.loads(data).get("agent"))
            except ValueError:
                pass
        if hosted and (agent == "frontier-tellico" or "frontier-tellico" in said
                       or (agent in ("build", "") and row[0] in parents)):
            days = {}
            for data in messages.get(row[0], []):
                try:
                    message = json.loads(data)
                except ValueError:
                    continue
                tokens = message.get("tokens") or {}
                m = model_ref(message.get("model")) or model
                stamp = (message.get("time") or {}).get("created")
                if not stamp or not m or m.startswith("tellico-"):
                    continue
                cache = tokens.get("cache") or {}
                add(days.setdefault((day_of(stamp), m), zero()), {
                    "input": tokens.get("input"), "output": (tokens.get("output") or 0) + (tokens.get("reasoning") or 0),
                    "cache_read": cache.get("read"), "cache_write": cache.get("write")})
            children = {sid for sid, w in workers.items() if w[1] == row[0]}
            leads.append({"id": row[0], "harness": "OpenCode", "days": days, "model": model,
                          "workers": children})

    for lead in leads:
        for (day, model), usage in lead["days"].items():
            if day_of(since_ms) <= day:
                put("lead", lead["id"], lead["harness"], model, day, usage, model)
        for sid in lead["workers"]:
            if sid in workers:
                claimed[sid] = lead

    for sid, row in workers.items():
        if row[4] < since_ms:
            continue
        lead = claimed.get(sid)
        parent = sessions.get(row[1]) if row[1] else None
        minutes = max(0, (row[5] or row[4]) - row[4]) / 60000
        usage = session_usage(row)
        if lead:
            put("worker", sid, lead["harness"], model_ref(row[3]) or "", day_of(row[4]), usage,
                lead["model"], lead["id"], minutes)
        elif parent is not None and LOCAL_LEAD_AGENT.match(parent[2] or ""):
            put("local", sid, "OpenCode", model_ref(row[3]) or "", day_of(row[4]), usage, reference,
                parent[0], minutes)
        elif row[1] is None:
            # A bridge run with no lead found: run by hand, or its lead's
            # transcript was gone before the ledger first saw it. Shown, but
            # not counted as a saving.
            put("unattributed", sid, "unattributed", model_ref(row[3]) or "", day_of(row[4]), usage,
                reference, None, minutes)

    for sid, row in sessions.items():
        if row[4] >= since_ms and LOCAL_LEAD_AGENT.match(row[2] or ""):
            put("local", sid, "OpenCode", model_ref(row[3]) or "", day_of(row[4]), session_usage(row),
                reference, None, max(0, (row[5] or row[4]) - row[4]) / 60000)
    return records


def load_ledger():
    try:
        data = json.loads(LEDGER.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_ledger(ledger):
    LEDGER.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=LEDGER.parent, prefix=".ledger.")
    with os.fdopen(fd, "w") as handle:
        json.dump(ledger, handle, separators=(",", ":"))
    os.replace(tmp, LEDGER)


def update(since_ms, prices, reference):
    """Merge fresh records into the ledger. Records whose source is gone stay."""
    ledger = load_ledger()
    ledger.update(build_records(since_ms, prices, reference))
    save_ledger(ledger)
    return ledger


# ---------------------------------------------------------------- push
#
# Each device sends its ledger rows to the relay on the gateway host, where
# Grafana reads every device's together. Numbers only: kind, lead tool,
# model, day, token counts, list-price cost, worker-minutes; session ids are
# hashed. Only rows that changed since the last successful push are sent, and
# the relay upserts, so a repeat is harmless.

def read_client_env():
    values = {}
    try:
        for line in (CONFIG_DIR / "client.env").read_text().splitlines():
            match = re.match(r"^([A-Z0-9_]+)='(.*)'$", line.strip())
            if match:
                values[match.group(1)] = match.group(2)
    except OSError:
        pass
    return values


def push_target():
    """(usage URL, key) or None when this device cannot reach a relay."""
    client = read_client_env()
    relay = ENV.get("TELLICO_RELAY_URL")
    if not relay:
        gateway = ENV.get("TELLICO_GATEWAY_URL") or client.get("TELLICO_GATEWAY_URL", "")
        if not gateway:
            return None
        relay = re.sub(r"/v1/?$", "", gateway.rstrip("/")) + "/tellico"
    # The installed mode's key is api-key; a tunnel install may also hold a
    # gateway key as api-key.gateway (see tellico_key_file).
    names = ["api-key"] if client.get("TELLICO_MODE", "tunnel") == "gateway" else ["api-key.gateway"]
    for path in ([Path(ENV["TELLICO_SAVINGS_KEY_FILE"])] if ENV.get("TELLICO_SAVINGS_KEY_FILE")
                 else [CONFIG_DIR / n for n in names]):
        try:
            key = path.read_text().strip()
        except OSError:
            continue
        if key:
            return relay.rstrip("/") + "/usage", key
    return None


def device_name():
    name = ENV.get("TELLICO_DEVICE") or socket.gethostname().split(".")[0]
    return re.sub(r"[^A-Za-z0-9._-]", "-", name)[:64] or "device"


def hashed(text):
    return hashlib.sha256(text.encode()).hexdigest()[:32]


def wire_record(key, record):
    usage = record["usage"]
    return {"key": hashed(key), "kind": record["kind"], "harness": record["harness"],
            "model": record["model"], "priced_at": record["priced_at"], "day": record["day"],
            "input": usage["input"], "cache_read": usage["cache_read"],
            "cache_write": usage["cache_write"], "output": usage["output"],
            "cost": record["cost"], "minutes": record.get("minutes") or 0,
            "lead": hashed(record["lead"]) if record.get("lead") else None}


def push(ledger, timeout=10):
    """Send changed rows; returns (sent, message). Never raises."""
    if ENV.get("TELLICO_SAVINGS_PUSH", "1") == "0":
        return 0, "push off (TELLICO_SAVINGS_PUSH=0)"
    target = push_target()
    if target is None:
        return 0, "not pushed: no gateway URL or gateway key on this device"
    url, key = target
    try:
        done = json.loads(PUSHED.read_text())
        if not isinstance(done, dict) or done.get("url") != url:
            done = {"url": url, "rows": {}}
    except (OSError, ValueError):
        done = {"url": url, "rows": {}}
    pending = []
    for ledger_key, record in ledger.items():
        row = wire_record(ledger_key, record)
        digest = hashed(json.dumps(row, sort_keys=True))
        if done["rows"].get(row["key"]) != digest:
            pending.append((row, digest))
    sent = 0
    device = device_name()
    for start in range(0, len(pending), PUSH_BATCH):
        batch = pending[start:start + PUSH_BATCH]
        body = json.dumps({"device": device, "records": [row for row, _ in batch]}).encode()
        request = urllib.request.Request(url, data=body, method="POST", headers={
            "Authorization": "Bearer " + key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                json.loads(response.read() or b"{}")
        except Exception as error:
            return sent, f"push to {url} failed after {sent} rows: {error}"
        for row, digest in batch:
            done["rows"][row["key"]] = digest
        sent += len(batch)
        try:
            PUSHED.parent.mkdir(parents=True, exist_ok=True)
            PUSHED.write_text(json.dumps(done))
        except OSError:
            pass
    return sent, f"pushed {sent} changed rows to {url} as {device}" if sent else "nothing new to push"


# ---------------------------------------------------------------- report

def summarise(ledger, since_day):
    rows = [r for r in ledger.values() if r.get("day", "") >= since_day]
    out = {"lead_cost": 0.0, "worker_value": 0.0, "lead_tokens": zero(), "worker_tokens": zero(),
           "worker_minutes": 0.0, "lead_sessions": set(), "worker_tasks": set(),
           "local_value": 0.0, "local_tokens": zero(), "local_sessions": set(),
           "loose_tokens": zero(), "loose_tasks": set(),
           "by_harness": {}, "by_day": {}, "sessions": {}}
    for r in rows:
        kind, day = r["kind"], r["day"]
        per_day = out["by_day"].setdefault(day, {"actual": 0.0, "frontier_only": 0.0, "local": 0.0})
        if kind == "lead":
            out["lead_cost"] += r["cost"]
            add(out["lead_tokens"], r["usage"])
            out["lead_sessions"].add(r["id"])
            per_day["actual"] += r["cost"]
            per_day["frontier_only"] += r["cost"]
            h = out["by_harness"].setdefault(r["harness"], {"actual": 0.0, "saved": 0.0, "sessions": set(), "tasks": set()})
            h["actual"] += r["cost"]
            h["sessions"].add(r["id"])
            s = out["sessions"].setdefault(r["id"], {"harness": r["harness"], "model": r["model"], "day": day,
                                                     "actual": 0.0, "saved": 0.0, "tasks": 0, "worker_tokens": 0})
            s["actual"] += r["cost"]
            s["day"] = min(s["day"], day)
        elif kind == "worker":
            out["worker_value"] += r["cost"]
            add(out["worker_tokens"], r["usage"])
            out["worker_tasks"].add(r["id"])
            out["worker_minutes"] += r.get("minutes") or 0
            per_day["frontier_only"] += r["cost"]
            h = out["by_harness"].setdefault(r["harness"], {"actual": 0.0, "saved": 0.0, "sessions": set(), "tasks": set()})
            h["saved"] += r["cost"]
            h["tasks"].add(r["id"])
            if r.get("lead"):
                s = out["sessions"].setdefault(r["lead"], {"harness": r["harness"], "model": r["priced_at"], "day": day,
                                                           "actual": 0.0, "saved": 0.0, "tasks": 0, "worker_tokens": 0})
                s["saved"] += r["cost"]
                s["tasks"] += 1
                s["worker_tokens"] += sum(r["usage"].values())
        elif kind == "unattributed":
            add(out["loose_tokens"], r["usage"])
            out["loose_tasks"].add(r["id"])
        elif kind == "local":
            out["local_value"] += r["cost"]
            add(out["local_tokens"], r["usage"])
            out["local_sessions"].add(r["id"])
            per_day["local"] += r["cost"]
    return out


def money(x):
    return f"${x:,.2f}" if abs(x) >= 0.01 or x == 0 else f"${x:,.4f}"


def tokens(n):
    for unit, size in (("B", 1e9), ("M", 1e6), ("k", 1e3)):
        if n >= size:
            return f"{n / size:,.1f}{unit}"
    return str(int(n))


def text_report(s, window, reference, missing):
    frontier_only = s["lead_cost"] + s["worker_value"]
    pct = 100 * s["worker_value"] / frontier_only if frontier_only else 0
    lines = [f"Tellico frontier-lead savings, {window}", ""]
    lines.append(f"  Frontier lead, actual           {money(s['lead_cost']):>12}   "
                 f"{len(s['lead_sessions'])} sessions, {tokens(sum(s['lead_tokens'].values()))} tokens")
    lines.append(f"  Frontier only, estimated        {money(frontier_only):>12}")
    lines.append(f"  Saved by the Qwen workers       {money(s['worker_value']):>12}   {pct:.0f}% of the estimate")
    lines.append(f"  Worker tasks                    {len(s['worker_tasks']):>12}   "
                 f"{tokens(sum(s['worker_tokens'].values()))} tokens, {s['worker_minutes']:.0f} worker-minutes")
    if s["by_harness"]:
        lines.append("")
        lines.append("  By lead          actual        saved    sessions  tasks")
        for name, h in sorted(s["by_harness"].items()):
            lines.append(f"  {name:<14} {money(h['actual']):>8} {money(h['saved']):>12} {len(h['sessions']):>10} {len(h['tasks']):>6}")
    if s["local_sessions"]:
        lines.append("")
        lines.append(f"  All-local sessions (build/orchestrate-tellico): {len(s['local_sessions'])}, "
                     f"{tokens(sum(s['local_tokens'].values()))} tokens, worth {money(s['local_value'])} on {reference}")
    if s["loose_tasks"]:
        lines.append(f"  Worker runs with no frontier lead found: {len(s['loose_tasks'])}, "
                     f"{tokens(sum(s['loose_tokens'].values()))} tokens (not counted as saved)")
    lines.append("")
    lines.append("  List prices from models.dev. On a Claude or ChatGPT plan, read dollars as plan usage.")
    lines.append("  The estimate prices the workers' tokens at the lead's model; it is not a measured A/B.")
    if missing:
        lines.append("  No price found for: " + ", ".join(sorted(missing)) + " (counted as $0).")
    return "\n".join(lines)


HTML_TEMPLATE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tellico Savings</title>
<style>
:root{--surface:#fcfcfb;--panel:#ffffff;--text:#0b0b0b;--text2:#52514e;--muted:#8a8984;--grid:#e6e5e0;
--s1:#2a78d6;--s2:#eb6834;--border:#e6e5e0}
@media (prefers-color-scheme:dark){:root{--surface:#1a1a19;--panel:#222220;--text:#f0efec;--text2:#c3c2b7;
--muted:#8f8e86;--grid:#383835;--s1:#3987e5;--s2:#d95926;--border:#383835}}
*{box-sizing:border-box}body{margin:0;background:var(--surface);color:var(--text);
font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 16px 48px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 10px}
.sub{color:var(--text2);margin:0 0 20px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.tile{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:14px 16px}
.tile .k{color:var(--text2);font-size:13px}.tile .v{font-size:26px;font-weight:600;font-variant-numeric:tabular-nums}
.tile .n{color:var(--muted);font-size:12px}
.chart{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;position:relative}
.legend{display:flex;gap:16px;font-size:13px;color:var(--text2);margin:0 0 6px 4px}
.sw{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
svg{display:block;width:100%;height:auto}svg text{fill:var(--text2);font-size:11px}
.tip{position:absolute;pointer-events:none;background:var(--panel);border:1px solid var(--border);
border-radius:8px;padding:8px 10px;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.12);display:none;white-space:nowrap}
table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border)}th{color:var(--text2);font-weight:500}
td.r,th.r{text-align:right}.wrap{overflow-x:auto}
.note{color:var(--text2);font-size:13px;max-width:72ch}
</style></head><body><main>
<h1>Frontier lead savings</h1>
<p class="sub">__WINDOW__ &middot; updated __UPDATED__</p>
<div class="tiles">__TILES__</div>
<h2>Per day: frontier spend vs. frontier-only estimate</h2>
<div class="chart"><div class="legend"><span><span class="sw" style="background:var(--s1)"></span>Actual frontier spend</span>
<span><span class="sw" style="background:var(--s2)"></span>Estimated, frontier model alone</span></div>
__CHART__<div class="tip" id="tip"></div></div>
<h2>Days</h2><div class="wrap"><table><thead><tr><th>Day</th><th class="r">Actual</th>
<th class="r">Frontier only</th><th class="r">Saved</th></tr></thead><tbody>__DAYS__</tbody></table></div>
<h2>Sessions</h2><div class="wrap"><table><thead><tr><th>Started</th><th>Lead</th><th>Model</th>
<th class="r">Actual</th><th class="r">Saved</th><th class="r">Worker tasks</th><th class="r">Worker tokens</th>
</tr></thead><tbody>__SESSIONS__</tbody></table></div>
<h2>How this is estimated</h2><p class="note">__NOTE__</p>
</main><script>
(function(){var tip=document.getElementById('tip'),box=tip.parentNode;
document.querySelectorAll('[data-day]').forEach(function(g){function show(e){
tip.textContent='';var d=g.dataset;[[d.day,''],['Actual',d.actual],['Frontier only',d.only],['Saved',d.saved]]
.forEach(function(p,i){var div=document.createElement('div');div.textContent=i?p[0]+': '+p[1]:p[0];
if(!i)div.style.fontWeight='600';tip.appendChild(div)});tip.style.display='block';
var r=box.getBoundingClientRect(),x=e.clientX-r.left+12;if(x+180>r.width)x-=200;
tip.style.left=x+'px';tip.style.top=(e.clientY-r.top+12)+'px'}
g.addEventListener('pointermove',show);g.addEventListener('pointerleave',function(){tip.style.display='none'})})})();
</script></body></html>"""


def svg_chart(by_day):
    # A continuous axis from the first frontier day to today, at most 60
    # days, so a gap between sessions reads as a gap.
    active = sorted(d for d, v in by_day.items() if v["frontier_only"])
    if not active:
        return '<p class="note">No frontier-lead sessions in this window yet.</p>'
    first = max(dt.date.fromisoformat(active[0]), dt.date.today() - dt.timedelta(days=59))
    days = [(first + dt.timedelta(days=i)).isoformat() for i in range((dt.date.today() - first).days + 1)]
    empty = {"actual": 0.0, "frontier_only": 0.0, "local": 0.0}
    by_day = {d: by_day.get(d, empty) for d in days}
    width, height, left, bottom, top = 960, 260, 56, 28, 12
    plot_w, plot_h = width - left - 8, height - bottom - top
    peak = max(max(by_day[d]["actual"], by_day[d]["frontier_only"]) for d in days) or 1
    step = plot_w / len(days)
    bar = max(2.0, min(18.0, step / 2 - 3))
    parts = [f'<svg viewBox="0 0 {width} {height}" role="img" aria-label="Daily frontier spend">']
    for i in range(5):
        value = peak * i / 4
        y = top + plot_h - plot_h * i / 4
        parts.append(f'<line x1="{left}" x2="{width - 8}" y1="{y:.1f}" y2="{y:.1f}" stroke="var(--grid)" stroke-width="1"/>')
        parts.append(f'<text x="{left - 6}" y="{y + 4:.1f}" text-anchor="end">{html.escape(money(value))}</text>')
    label_every = max(1, len(days) // 8)
    for i, day in enumerate(days):
        d = by_day[day]
        x = left + i * step + step / 2
        saved = d["frontier_only"] - d["actual"]
        parts.append(f'<g data-day="{day}" data-actual="{html.escape(money(d["actual"]))}" '
                     f'data-only="{html.escape(money(d["frontier_only"]))}" data-saved="{html.escape(money(saved))}">')
        parts.append(f'<rect x="{x - step / 2:.1f}" y="{top}" width="{step:.1f}" height="{plot_h}" fill="transparent"/>')
        for offset, value, color in ((-bar - 1, d["actual"], "var(--s1)"), (1, d["frontier_only"], "var(--s2)")):
            h = plot_h * value / peak
            if h > 0:
                y = top + plot_h - h
                r = min(4, bar / 2, h)
                parts.append(f'<path d="M{x + offset:.1f},{top + plot_h:.1f} v{-(h - r):.1f} q0,{-r:.1f} {r:.1f},{-r:.1f} '
                             f'h{bar - 2 * r:.1f} q{r:.1f},0 {r:.1f},{r:.1f} v{h - r:.1f} z" fill="{color}"/>')
        parts.append("</g>")
        if i % label_every == 0:
            parts.append(f'<text x="{x:.1f}" y="{height - 8}" text-anchor="middle">{day[5:]}</text>')
    parts.append("</svg>")
    return "".join(parts)


def html_report(s, window, reference, missing):
    frontier_only = s["lead_cost"] + s["worker_value"]
    pct = 100 * s["worker_value"] / frontier_only if frontier_only else 0
    tiles = [
        ("Saved by the Qwen workers", money(s["worker_value"]), f"{pct:.0f}% of the frontier-only estimate"),
        ("Actual frontier spend", money(s["lead_cost"]),
         f"{len(s['lead_sessions'])} sessions, {tokens(sum(s['lead_tokens'].values()))} tokens"),
        ("Frontier only, estimated", money(frontier_only), "lead + workers' tokens at the lead's prices"),
        ("Worker tasks", str(len(s["worker_tasks"])),
         f"{tokens(sum(s['worker_tokens'].values()))} tokens, {s['worker_minutes']:.0f} worker-minutes"),
    ]
    if s["local_sessions"]:
        tiles.append(("All-local sessions", money(s["local_value"]),
                      f"{len(s['local_sessions'])} sessions' tokens, priced at {reference}"))
    tile_html = "".join(f'<div class="tile"><div class="k">{html.escape(k)}</div><div class="v">{html.escape(v)}</div>'
                        f'<div class="n">{html.escape(n)}</div></div>' for k, v, n in tiles)
    days = "".join(f"<tr><td>{d}</td><td class=r>{money(v['actual'])}</td><td class=r>{money(v['frontier_only'])}</td>"
                   f"<td class=r>{money(v['frontier_only'] - v['actual'])}</td></tr>"
                   for d, v in sorted(s["by_day"].items(), reverse=True) if v["frontier_only"])
    sessions = "".join(
        f"<tr><td>{html.escape(v['day'])}</td><td>{html.escape(v['harness'])}</td><td>{html.escape(v['model'])}</td>"
        f"<td class=r>{money(v['actual'])}</td><td class=r>{money(v['saved'])}</td><td class=r>{v['tasks']}</td>"
        f"<td class=r>{tokens(v['worker_tokens'])}</td></tr>"
        for _, v in sorted(s["sessions"].items(), key=lambda kv: kv[1]["day"], reverse=True))
    note = ("A frontier-lead session's actual cost is its own tokens at its model's list price (models.dev). "
            "Had that model done everything, it would also have processed the workers' tokens, so the "
            "frontier-only estimate adds them at the same prices, keeping the workers' cached/uncached split. "
            "This is an estimate, not a measured comparison: the frontier model would not have taken exactly "
            "the workers' steps, tokenizers differ, and the lead's coordination overhead counts as spent in both. "
            "On a Claude or ChatGPT plan, read dollars as plan usage at list prices.")
    if missing:
        note += " No price was found for " + ", ".join(sorted(missing)) + "; those count as $0."
    return (HTML_TEMPLATE.replace("__WINDOW__", html.escape(window))
            .replace("__UPDATED__", dt.datetime.now().strftime("%Y-%m-%d %H:%M"))
            .replace("__TILES__", tile_html).replace("__CHART__", svg_chart(s["by_day"]))
            .replace("__DAYS__", days or "<tr><td colspan=4>No data yet.</td></tr>")
            .replace("__SESSIONS__", sessions or "<tr><td colspan=7>No frontier-lead sessions yet.</td></tr>")
            .replace("__NOTE__", html.escape(note)))


def parse_window(text):
    if text == "all":
        return 0, "all recorded history"
    match = re.fullmatch(r"(\d+)([hd])", text)
    if not match:
        raise argparse.ArgumentTypeError("use e.g. 24h, 7d, 30d or all")
    hours = int(match.group(1)) * (24 if match.group(2) == "d" else 1)
    return int((time.time() - hours * 3600) * 1000), f"last {text}"


def main(argv=None):
    parser = argparse.ArgumentParser(prog="tellico-savings", description=__doc__.split("\n\n")[0])
    parser.add_argument("window", nargs="?", default="30d", help="24h, 7d, 30d (default) or all")
    parser.add_argument("--html", metavar="PATH", help="also write an HTML dashboard to PATH")
    parser.add_argument("--json", action="store_true", help="print the summary as JSON")
    parser.add_argument("--reference", default=ENV.get("TELLICO_SAVINGS_REFERENCE", DEFAULT_REFERENCE),
                        help="provider/model for work with no frontier lead (default %(default)s)")
    parser.add_argument("--no-fetch", action="store_true", help="do not refresh prices from models.dev")
    parser.add_argument("--update-only", action="store_true", help="refresh the ledger and print nothing")
    parser.add_argument("--no-push", action="store_true",
                        help="do not send this device's rows to the gateway host's dashboard")
    args = parser.parse_args(argv)
    try:
        since_ms, window = parse_window(args.window)
    except argparse.ArgumentTypeError as error:
        parser.error(str(error))
    prices = Prices(load_catalog(fetch=not args.no_fetch))
    # Sources are rescanned over at least 35 days, so a short window never
    # forgets older ledger rows and a daily run keeps the ledger whole.
    scan_from = min(since_ms, int((time.time() - 35 * 86400) * 1000)) if since_ms else 0
    ledger = update(scan_from, prices, args.reference)
    pushed = (0, "push skipped (--no-push)") if args.no_push else push(ledger)
    if args.update_only:
        return 0
    summary = summarise(ledger, day_of(since_ms) if since_ms else "")
    if args.json:
        frontier_only = summary["lead_cost"] + summary["worker_value"]
        print(json.dumps({"window": window, "actual": round(summary["lead_cost"], 4),
                          "frontier_only": round(frontier_only, 4), "saved": round(summary["worker_value"], 4),
                          "lead_sessions": len(summary["lead_sessions"]), "worker_tasks": len(summary["worker_tasks"]),
                          "lead_tokens": summary["lead_tokens"], "worker_tokens": summary["worker_tokens"],
                          "local_value": round(summary["local_value"], 4),
                          "by_day": summary["by_day"], "unpriced": sorted(prices.missing)}, indent=2))
    else:
        print(text_report(summary, window, args.reference, prices.missing))
        print(f"\n  This device only. Every device: the Frontier savings dashboard in Grafana ({pushed[1]}).")
    if args.html:
        path = Path(args.html).expanduser()
        path.write_text(html_report(summary, window, args.reference, prices.missing))
        print(f"\nDashboard: {path}", file=sys.stderr if args.json else sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
