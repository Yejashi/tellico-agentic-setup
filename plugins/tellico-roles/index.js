// Gives each Tellico agent its role tail, after the shared core prompt.
//
// Every Tellico agent's "prompt" in config/opencode.json is the same file,
// prompts/core.md, so leads and workers send a byte-identical system prefix
// and share the server's prompt cache up to the point where they differ. What
// does differ -- a solo engineer, a lead who may delegate, a worker -- is in
// prompts/roles/, and this plugin hands it to OpenCode as the agent's
// instructions, which OpenCode 2.5.0 renders after <env>, at the end of the
// system message, for subagents too (verified 2026-12-15).
//
// Plugins are copied, not rendered, so the role files are found relative to
// this file: <config_dir>/plugins/tellico-roles/ beside <config_dir>/prompts/.
//
// editor.update() creates an agent that does not exist, which would make a
// usable primary agent with OpenCode's default prompt out of a role id the
// config no longer defines. This transform also runs before OpenCode has
// added the config's agents (measured on 2.5.0: only the built-ins are
// listed), so the editor cannot be asked. An id is therefore updated only
// when the installed opencode.json defines it, or the editor already knows it
// -- which is how "build", OpenCode's own agent, qualifies when t3code's
// server redefines it as build-tellico (TELLICO_T3CODE).
//
// The same plugin makes the identity block shared. OpenCode puts a "# Your
// Model" part (display name, provider ID, model ID) right after the agent
// prompt, and a lead's and a worker's differ in name and provider
// ("Tellico 0" / "tellico-0" against "Tellico 0 worker" / "tellico-0-worker"),
// so without a change the two requests diverge right after the core and the
// skills list, AGENTS.md, date and <env> behind it are not shared. The
// context hook replaces that part with "# Your Model\n- Model ID: <id>" for
// the Tellico agents, which is the same on every provider serving the model.
// Measured on 2.5.0 with a lead and a worker on different providers: the
// shared prefix then runs to the end of <env>, where the role tails begin
// (5,104 of about 5,390 characters in the probe). Changes made in the context hook reach
// the wire and are never stored, and this one is deterministic, so the
// system text stays byte-stable across a session's requests.
//
// Never throws: a missing or unreadable role file, or an unreadable config,
// skips that role and the agent runs on the core prompt alone.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROLES = {
  "build-tellico-0": "build.md",
  "build-tellico-1": "build.md",
  "orchestrate-tellico-0": "orchestrate.md",
  "orchestrate-tellico-1": "orchestrate.md",
  "tellico-worker-0": "worker.md",
  "tellico-worker-1": "worker.md",
};

function local(relative) {
  try {
    return fileURLToPath(new URL(relative, import.meta.url));
  } catch {
    return "";
  }
}

function t3code() {
  return ["1", "true", "yes", "on"].includes(String(process.env.TELLICO_T3CODE || "").toLowerCase());
}

function readRole(file) {
  const dir = local("../../prompts/roles/");
  if (!dir) return "";
  try {
    return readFileSync(dir + file, "utf8").trim();
  } catch {
    return "";
  }
}

// Agent ids the installed config defines: the file beside this plugin's
// directory, and the one the launcher names, when that is another.
function configuredIds() {
  const ids = new Set();
  for (const path of [local("../../opencode.json"), process.env.OPENCODE_CONFIG]) {
    if (!path) continue;
    try {
      const agents = JSON.parse(readFileSync(path, "utf8")).agent;
      if (agents && typeof agents === "object") for (const id of Object.keys(agents)) ids.add(id);
    } catch {
      // Unreadable or not JSON: it defines nothing we can rely on.
    }
  }
  return ids;
}

function known(editor, id) {
  try {
    return typeof editor.get === "function" && editor.get(id) !== undefined;
  } catch {
    return false;
  }
}

function assign(editor) {
  const table = { ...ROLES };
  if (t3code()) table.build = "build.md";
  const configured = configuredIds();
  for (const [id, file] of Object.entries(table)) {
    try {
      if (!configured.has(id) && !known(editor, id)) continue;
      const text = readRole(file);
      if (!text) continue;
      editor.update(id, (agent) => {
        agent.instructions = { selected: text, unselected: "" };
      });
    } catch {
      // One role failing must not take the others, or the session, with it.
    }
  }
}

const IDENTITY = "# Your Model\n";

function shareIdentity(request) {
  if (!request || !Array.isArray(request.system)) return;
  const agent = request.agent;
  if (typeof agent !== "string" || !(agent in ROLES || (agent === "build" && t3code()))) return;
  const id = request.model && typeof request.model.id === "string" ? request.model.id : "";
  if (!id) return;
  const index = request.system.findIndex(part => part && typeof part.text === "string" && part.text.startsWith(IDENTITY));
  if (index < 0) return;
  request.system[index] = { ...request.system[index], type: "text", text: IDENTITY + "- Model ID: " + id };
}

function release(registration) {
  try {
    if (typeof registration === "function") registration();
    else if (registration && typeof registration.dispose === "function") registration.dispose();
  } catch {
    // Nothing to undo.
  }
}

async function setup(context) {
  const registrations = [];
  try {
    registrations.push(await context.agent.transform((editor) => assign(editor)));
  } catch {
    // No role tails; the agents run on the core prompt alone.
  }
  try {
    registrations.push(await context.session.hook("context", (request) => {
      try {
        shareIdentity(request);
      } catch {
        // The request goes out with OpenCode's own identity block.
      }
    }));
  } catch {
    // No identity rewrite; leads and workers share less of the prefix.
  }
  return () => {
    for (const registration of registrations) release(registration);
  };
}

export default {
  id: "tellico-roles",
  setup,
};
