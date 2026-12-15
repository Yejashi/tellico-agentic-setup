// One tool-list trim and optional metadata-only timing.
//
// On OpenCode 2.5 subagents always run in the background: the subagent call
// returns a sessionID at once and the worker's report arrives later as a
// <background-result> user message that wakes the lead (measured
// 2026-12-15; there is no foreground mode left to choose). A dispatch return
// is an acknowledgement, not worker completion. Never infer node occupancy
// from it or encourage tasks just to occupy both servers.
import { constants, openSync, closeSync, fstatSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";

// `subagent` is the tool; `task` is its older name, kept in case OpenCode
// hands this hook the legacy spelling.
const DISPATCH_TOOLS = new Set(["task", "subagent"]);
const WORKER_NODE_RE = /^tellico-worker-([01])$/;
const MAX_TRACKED = 4096;
// The dispatch guidance itself is in prompts/roles/orchestrate.md, the
// delegating lead's role tail ("How dispatch works here"). This plugin used
// to push the same lines onto every request as well; one copy is enough.

// Code Mode tools are denied by permission in config/opencode.json, but
// opencode_worktree_remove is gated by the "edit" permission rather than its
// own name, so no rule can hide it without denying edits (measured on
// 2.5.0). With "execute" denied it would be offered as a direct tool, about
// 134 tokens on every request, so it is dropped from the request's tool list
// here. That only hides it from the model; it is a trim, not a guard.
const TRIMMED_TOOLS = ["opencode_worktree_remove"];

function createTracker() {
  const calls = new Map();
  const tracePath = process.env.TELLICO_AGENT_TRACE;
  const tracing = tracePath && isAbsolute(tracePath);
  const lead = process.env.TELLICO_LEAD_NODE;

  function trace(record) {
    if (!tracing) return;
    let fd;
    try {
      // Never follow a symlink or block on a pipe/device. Files created here
      // are private; existing files keep the permissions the user chose.
      fd = openSync(tracePath, constants.O_WRONLY | constants.O_APPEND |
        constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      if (!fstatSync(fd).isFile()) return;
      writeSync(fd, JSON.stringify({ at: new Date().toISOString(),
        pid: process.pid, ...record }) + "\n");
    } catch {
      // Diagnostics must never block a tool or fail a session.
    } finally {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* Best effort. */ } }
    }
  }

  function before(sessionID, callID, tool, args) {
    try {
      if (!sessionID || !callID) return;
      const dispatch = DISPATCH_TOOLS.has(tool);
      if (!dispatch && !tracing) return;
      const agentValue = args && (args.agent || args.subagent_type || args.agentName);
      const agent = dispatch && typeof agentValue === "string" ? agentValue : "";
      const node = WORKER_NODE_RE.exec(agent)?.[1] || null;
      const resume = args && (args.sessionID ?? args.task_id);
      const key = JSON.stringify([sessionID, callID]);
      if (calls.size >= MAX_TRACKED) calls.delete(calls.keys().next().value);
      // Store no arguments, prompt text, commands, paths or tool outputs.
      calls.set(key, { sessionID, callID, tool, dispatch, agent, node,
        start: performance.now() });
      trace({ event: dispatch ? "dispatch_start" : "tool_start",
        session: sessionID, call: callID, tool,
        lead_node: lead === "0" || lead === "1" ? lead : null,
        ...(dispatch ? { worker: node ? agent : null, node, mode: "background",
          resumed: typeof resume === "string" && resume.length > 0 } : {}) });
    } catch {
      // Optional guidance must never fail the user's work.
    }
  }

  function after(sessionID, callID, tool) {
    try {
      const key = JSON.stringify([sessionID, callID]);
      const entry = calls.get(key);
      if (!entry || entry.tool !== tool) return;
      calls.delete(key);
      trace({ event: entry.dispatch ? "dispatch_return" : "tool_return",
        session: sessionID, call: callID, tool,
        duration_ms: Math.round(performance.now() - entry.start),
        ...(entry.dispatch ? { worker: entry.node ? entry.agent : null,
          node: entry.node, mode: "background",
          // The return is the dispatch acknowledgement, not the worker's end.
          completion_observable: false } : {}) });
    } catch { /* As above. */ }
  }

  return { before, after };
}

async function setup(context) {
  const tracker = createTracker();
  const registrations = [
    await context.tool.hook("execute.before", event => {
      if (event) tracker.before(event.sessionID, event.id, event.tool, event.input);
    }),
    await context.tool.hook("execute.after", event => {
      if (event) tracker.after(event.sessionID, event.id, event.tool);
    }),
    await context.session.hook("context", request => {
      try {
        const tools = request?.tools;
        if (tools && typeof tools === "object" && !Array.isArray(tools)) {
          for (const name of TRIMMED_TOOLS) delete tools[name];
        }
      } catch {
        // Trimming is optional; a request must still go out.
      }
    }),
  ];
  return async () => {
    for (const registration of registrations) {
      try { await registration.dispose(); } catch { /* Shutting down. */ }
    }
  };
}

export default { id: "tellico-dispatch-balance", setup };
