// Keeps the frontier lead from editing files when a client's session rules
// would let it. frontier-tellico denies "edit" at the agent level, and that
// holds in a plain session; but OpenCode 2.2.5 lets a session's own rules win
// over the agent's, and t3code writes "*": "allow" for its full-access mode
// and "edit": "allow" for auto-accept -- measured on 2026-11-14, the lead's
// write went through in both. The lead editing is exactly what makes a
// frontier lead expensive, so the check is repeated here, at execution time.
//
// Allowlist-first like every guard here: only a session whose agent is known
// to be the frontier lead is blocked; any lookup failure lets the call
// through. Workers run in child sessions under their own agents and are never
// touched. OpenCode 1 gets no hook: there the agent rule is not overridden by
// any client this repository supports.

const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "patch", "apply_patch"]);

export function isFrontierLead(agent, env = process.env) {
  if (agent === "frontier-tellico") return true;
  // t3code always runs the agent named "build"; on the Tellico Frontier
  // instance the launcher redefines build as the frontier lead.
  return agent === "build" && env.TELLICO_T3CODE === "frontier";
}

export const BLOCKED =
  "[frontier-guard] blocked: the frontier lead does not edit files. Brief a " +
  "worker (tellico-worker-0 or tellico-worker-1) with the change, its exact " +
  "write scope and an acceptance check, then verify its diff.";

export async function check(tool, sessionID, agentOf) {
  if (!WRITE_TOOLS.has(tool) || !sessionID) return;
  let agent;
  try {
    agent = await agentOf(sessionID);
  } catch {
    return;
  }
  if (isFrontierLead(agent)) throw new Error(BLOCKED);
}

async function setup(context) {
  const agentOf = async sessionID => {
    const info = await context.session.get({ sessionID });
    return info?.agent ?? info?.data?.agent;
  };
  const registration = await context.tool.hook("execute.before", event =>
    check((event && event.tool) || "", event && event.sessionID, agentOf));
  return () => registration.dispose();
}

export default {
  id: "tellico-frontier-guard",
  server: async () => ({}),
  setup,
};
