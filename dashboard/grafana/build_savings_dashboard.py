#!/usr/bin/env python3
"""Writes tellico-savings.json, the Grafana "Frontier savings" dashboard.

Run it after changing a panel:  python3 dashboard/grafana/build_savings_dashboard.py

Every query reads the relay's frontier_usage table (relay/tellico_relay.py,
UsageStore), which each device's tellico-savings fills, through the
frser-sqlite-datasource plugin as the "Tellico frontier usage" data source.
Rows are per session and day: "ts" is that day's UTC midnight in Unix
seconds, so a range picks whole days. kind is lead (the frontier model's own
tokens, at its list price), worker (a Qwen worker's tokens priced at its
lead's model: what the lead would have paid to do that work itself), local
(all-local sessions priced at a reference model) or unattributed (workers
with no lead found; never counted as saved).
"""

import json
import os

DS = {"type": "frser-sqlite-datasource", "uid": "tellico-usage"}
FILTER = ("ts >= $__from / 1000 AND ts < $__to / 1000 "
          "AND user IN (${user:singlequote}) AND device IN (${device:singlequote})")
ACTUAL, ESTIMATE = "#2a78d6", "#eb6834"  # Categorical slots 1 and 2 of the dataviz palette.

panels = []


def query(sql, ref="A"):
    return {"refId": ref, "datasource": DS, "queryType": "table", "queryText": sql, "rawQueryText": sql,
            "timeColumns": ["time"]}


def add(kind, title, grid, sql, description="", unit=None, decimals=None, options=None, custom=None,
        overrides=None, color=None):
    defaults = {"custom": custom or {}, "color": color or {"mode": "palette-classic"}}
    if unit:
        defaults["unit"] = unit
    if decimals is not None:
        defaults["decimals"] = decimals
    panels.append({
        "id": len(panels) + 1, "type": kind, "title": title, "description": description,
        "gridPos": dict(zip(("x", "y", "w", "h"), grid)), "datasource": DS,
        "targets": [query(sql)], "options": options or {},
        "fieldConfig": {"defaults": defaults, "overrides": overrides or []}})


def stat(title, grid, expression, unit="currencyUSD", decimals=2, description=""):
    add("stat", title, grid, "SELECT %s AS value FROM frontier_usage WHERE %s" % (expression, FILTER),
        description, unit, decimals,
        options={"reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
                 "colorMode": "none", "graphMode": "none", "justifyMode": "center", "textMode": "value"},
        color={"mode": "fixed", "fixedColor": "text"})


def fixed(name, colour):
    return {"matcher": {"id": "byName", "options": name},
            "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": colour}}]}


LEAD = "kind = 'lead'"
WORKER = "kind = 'worker'"
TOKENS = "(input + cache_read + cache_write + output)"

stat("Saved by the Qwen workers", (0, 0, 6, 4), "SUM(CASE WHEN %s THEN cost END)" % WORKER,
     description="The workers' tokens priced at their lead's model: what the lead would have paid to do "
                 "that work itself. An estimate, not a measured comparison.")
stat("Actual frontier spend", (6, 0, 6, 4), "SUM(CASE WHEN %s THEN cost END)" % LEAD,
     description="The frontier lead's own tokens at its model's list price. On a Claude or ChatGPT plan, "
                 "read it as plan usage.")
stat("Frontier only, estimated", (12, 0, 6, 4), "SUM(CASE WHEN kind IN ('lead', 'worker') THEN cost END)",
     description="Actual spend plus the workers' tokens at the lead's prices.")
stat("Share saved", (18, 0, 6, 4),
     "SUM(CASE WHEN %s THEN cost END) / NULLIF(SUM(CASE WHEN kind IN ('lead', 'worker') THEN cost END), 0)"
     % WORKER, unit="percentunit", decimals=0)
stat("Frontier tokens", (0, 4, 6, 3), "SUM(CASE WHEN %s THEN %s END)" % (LEAD, TOKENS), unit="short", decimals=1,
     description="Input (fresh, cache read and cache write) plus output tokens of the frontier lead.")
stat("Worker tokens", (6, 4, 6, 3), "SUM(CASE WHEN %s THEN %s END)" % (WORKER, TOKENS), unit="short", decimals=1)
stat("Worker tasks", (12, 4, 6, 3), "COUNT(DISTINCT CASE WHEN %s THEN key END)" % WORKER, unit="none", decimals=0)
stat("All-local sessions, at reference prices", (18, 4, 6, 3), "SUM(CASE WHEN kind = 'local' THEN cost END)",
     description="build-tellico and orchestrate-tellico sessions with no frontier model, priced at the "
                 "reference model (GPT-6.1 Terra unless tellico-savings --reference says otherwise).")

add("timeseries", "Per day: actual frontier spend vs. frontier only", (0, 7, 24, 9),
    "SELECT ts AS time, SUM(CASE WHEN %s THEN cost ELSE 0 END) AS \"Actual frontier spend\", "
    "SUM(CASE WHEN kind IN ('lead', 'worker') THEN cost ELSE 0 END) AS \"Frontier only, estimated\" "
    "FROM frontier_usage WHERE %s GROUP BY ts ORDER BY ts" % (LEAD, FILTER),
    "The gap between the two bars is what the workers saved that day.", unit="currencyUSD", decimals=2,
    custom={"drawStyle": "bars", "fillOpacity": 85, "lineWidth": 1, "barAlignment": 0, "axisSoftMin": 0,
            "showPoints": "never"},
    options={"legend": {"displayMode": "list", "placement": "bottom", "showLegend": True},
             "tooltip": {"mode": "multi", "sort": "none"}},
    overrides=[fixed("Actual frontier spend", ACTUAL), fixed("Frontier only, estimated", ESTIMATE)])

add("table", "By device", (0, 16, 12, 8),
    "SELECT device AS Device, SUM(CASE WHEN %s THEN cost END) AS Actual, "
    "SUM(CASE WHEN %s THEN cost END) AS Saved, "
    "SUM(CASE WHEN %s THEN %s END) AS \"Frontier tokens\", SUM(CASE WHEN %s THEN %s END) AS \"Worker tokens\", "
    "COUNT(DISTINCT CASE WHEN %s THEN key END) AS \"Worker tasks\" "
    "FROM frontier_usage WHERE %s GROUP BY device ORDER BY Saved DESC"
    % (LEAD, WORKER, LEAD, TOKENS, WORKER, TOKENS, WORKER, FILTER),
    overrides=[{"matcher": {"id": "byRegexp", "options": "Actual|Saved"},
                "properties": [{"id": "unit", "value": "currencyUSD"}, {"id": "decimals", "value": 2}]},
               {"matcher": {"id": "byRegexp", "options": ".*tokens"},
                "properties": [{"id": "unit", "value": "short"}]}])

add("table", "By lead and model", (12, 16, 12, 8),
    "SELECT harness AS Lead, priced_at AS Model, SUM(CASE WHEN %s THEN cost END) AS Actual, "
    "SUM(CASE WHEN %s THEN cost END) AS Saved, "
    "SUM(CASE WHEN %s THEN %s END) AS \"Frontier tokens\" "
    "FROM frontier_usage WHERE %s AND kind IN ('lead', 'worker') AND harness != 'unattributed' "
    "GROUP BY harness, priced_at ORDER BY Actual DESC" % (LEAD, WORKER, LEAD, TOKENS, FILTER),
    overrides=[{"matcher": {"id": "byRegexp", "options": "Actual|Saved"},
                "properties": [{"id": "unit", "value": "currencyUSD"}, {"id": "decimals", "value": 2}]},
               {"matcher": {"id": "byName", "options": "Frontier tokens"},
                "properties": [{"id": "unit", "value": "short"}]}])

add("timeseries", "Tokens per day", (0, 24, 24, 8),
    "SELECT ts AS time, SUM(CASE WHEN %s THEN %s ELSE 0 END) AS \"Frontier lead\", "
    "SUM(CASE WHEN %s THEN %s ELSE 0 END) AS \"Qwen workers\" "
    "FROM frontier_usage WHERE %s GROUP BY ts ORDER BY ts" % (LEAD, TOKENS, WORKER, TOKENS, FILTER),
    "Where the tokens went: the metered frontier lead, or the free local workers.", unit="short",
    custom={"drawStyle": "bars", "fillOpacity": 85, "lineWidth": 1, "axisSoftMin": 0, "showPoints": "never"},
    options={"legend": {"displayMode": "list", "placement": "bottom", "showLegend": True},
             "tooltip": {"mode": "multi", "sort": "none"}},
    overrides=[fixed("Frontier lead", ACTUAL), fixed("Qwen workers", ESTIMATE)])

panels.append({
    "id": len(panels) + 1, "type": "text", "title": "How this is estimated",
    "gridPos": {"x": 0, "y": 32, "w": 24, "h": 5},
    "options": {"mode": "markdown", "content": (
        "Each device's `tellico-savings` reads its own Claude Code transcripts, Codex rollouts and OpenCode "
        "database and pushes per-session, per-day totals here with its gateway key: token counts and "
        "list-price costs only, session ids hashed. **Actual** is the frontier lead's own tokens at its "
        "model's list price (models.dev). **Frontier only** adds the workers' tokens at that same model's "
        "prices, keeping their cached/uncached split. It is an estimate, not a measured comparison: the "
        "frontier model would not have taken exactly the workers' steps, tokenizers differ, and the lead's "
        "coordination overhead counts as spent in both. Days are the device's local dates.")}})


def variable(name, label):
    sql = "SELECT DISTINCT %s FROM frontier_usage ORDER BY 1" % name
    return {"name": name, "label": label, "type": "query", "datasource": DS,
            "query": {"rawQueryText": sql, "queryText": sql, "queryType": "table"},
            "definition": sql, "refresh": 2, "multi": True, "includeAll": True,
            "current": {"selected": True, "text": ["All"], "value": ["$__all"]}, "sort": 1}


DASHBOARD = {
    "uid": "tellico-savings",
    "title": "Frontier savings",
    "description": "What the frontier lead cost across every device, and what the Qwen workers saved.",
    "tags": ["tellico"],
    "timezone": "browser",
    "editable": False,
    "graphTooltip": 1,
    "time": {"from": "now-30d", "to": "now"},
    "refresh": "5m",
    "schemaVersion": 39,
    "templating": {"list": [variable("user", "User"), variable("device", "Device")]},
    "panels": panels,
}

if __name__ == "__main__":
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tellico-savings.json")
    with open(out, "w", encoding="utf-8") as handle:
        json.dump(DASHBOARD, handle, indent=1)
        handle.write("\n")
    print(out)
