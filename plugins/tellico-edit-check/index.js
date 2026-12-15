// Runs a fast syntax check on a file right after an agent edits or writes
// it, and appends any problems to the tool's result.
//
// Why: an edit that leaves a file unparsable (a dropped bracket, a broken
// indent, a stray quote in JSON) is otherwise found only when the agent next
// runs the tests -- often several edits later, when the cause is no longer
// obvious -- or not at all, when it finishes without running them. Mined
// worker sessions showed whole verification cycles spent on errors a parser
// would have named at the edit, and the core prompt asks agents to keep the
// tree importable. Feedback at the edit costs no tokens when the file is
// clean, and one short block when it is not.
//
// How: in execute.after for edit and write (arguments path, or the older
// filePath), a checker chosen by extension or shebang runs with a 5 s
// timeout and no network: python3 compile() (plus ruff's syntax and
// undefined-name rules when ruff is on PATH), node --check, JSON.parse, sh -n
// or bash -n, and a PyYAML parse when PyYAML is importable. Problems are
// appended to result.content, which is what the model reads on OpenCode
// 2.5.0 (result.output is shadowed whenever content has parts; verified
// 2026-12-15): "Problems in <path> after this edit:" and at most 20 lines.
//
// Silent when the file is clean, when no checker fits (TypeScript is skipped:
// tsc is too slow to run per edit), or when the checker is unavailable. Never
// throws. TELLICO_EDIT_CHECK=0 turns it off.

import { checkFile } from "./check.js";

const TOOLS = new Set(["edit", "write", "multiedit"]);

function stringArg(args, key) {
  const value = args && typeof args === "object" ? args[key] : undefined;
  return typeof value === "string" ? value : "";
}

function append(result, text) {
  // Once only, should a second instance of this plugin see the same call.
  const header = text.split("\n")[0];
  if (Array.isArray(result.content) && result.content.some(part => part && typeof part.text === "string" && part.text.startsWith(header))) return;
  // Merge into the existing text part rather than adding a second part: with
  // Magic Context loaded, a multi-part result reaches the model as a JSON
  // array literal with escaped newlines (measured 2026-12-15), while a single
  // text part stays plain text.
  const parts = Array.isArray(result.content) ? result.content : [];
  const last = [...parts].reverse().find(part => part && part.type === "text" && typeof part.text === "string");
  if (last) {
    last.text = last.text + "\n\n" + text;
  } else if (parts.length) {
    parts.push({ type: "text", text });
  } else if (typeof result.output === "string") {
    result.content = [{ type: "text", text: result.output + "\n\n" + text }];
  } else {
    result.content = [{ type: "text", text }];
  }
}

async function setup(context) {
  const root = (context && context.location && context.location.directory) || "";
  const registration = await context.tool.hook("execute.after", async (event) => {
    try {
      if (process.env.TELLICO_EDIT_CHECK === "0") return;
      if (!event || event.status !== "completed" || !TOOLS.has(event.tool)) return;
      if (!event.result || typeof event.result !== "object") return;
      const path = stringArg(event.input, "path") || stringArg(event.input, "filePath") || stringArg(event.input, "file_path");
      if (!path) return;
      const problems = await checkFile(path, root || process.cwd());
      if (problems) append(event.result, problems);
    } catch {
      // The edit stands as reported.
    }
  });
  return () => registration.dispose();
}

export default {
  id: "tellico-edit-check",
  setup,
};
