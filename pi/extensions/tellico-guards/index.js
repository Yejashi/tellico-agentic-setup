// Two of the OpenCode guards, for pi: the destructive-command guard and the
// syntax check after an edit. The logic is shared, not copied: it is imported
// from the OpenCode plugins, which install.sh puts in the same configuration
// directory (<config>/plugins beside <config>/pi), so "../../../plugins"
// resolves both in this checkout and in the installed copy.
//
// - tellico-git-guard: a bash command that would discard work or hit other
//   people's processes (git reset --hard, clean -f, push --force, pkill node,
//   docker volume rm, ...) is blocked through pi's tool_call event, with the
//   safe alternative in the reason. TELLICO_GIT_GUARD=0 turns it off.
// - tellico-edit-check: after a successful edit or write, a fast syntax check
//   by file type (python compile, node --check, sh -n, JSON, YAML) appends
//   "Problems in <path> after this edit" to the tool result through
//   tool_result. Silent when clean. TELLICO_EDIT_CHECK=0 turns it off.
//
// Unlike secret-guard, these fail open: pi blocks a tool when a tool_call
// handler throws, so every handler here catches its own errors, and a guard
// whose module cannot be loaded simply does nothing.

let judgeFn;
let checkFileFn;

async function loadJudge() {
  if (judgeFn === undefined) {
    try {
      judgeFn = (await import("../../../plugins/tellico-git-guard/judge.js")).judge;
    } catch {
      judgeFn = null;
    }
  }
  return judgeFn;
}

async function loadCheck() {
  if (checkFileFn === undefined) {
    try {
      checkFileFn = (await import("../../../plugins/tellico-edit-check/check.js")).checkFile;
    } catch {
      checkFileFn = null;
    }
  }
  return checkFileFn;
}

function str(input, key) {
  const value = input && typeof input === "object" ? input[key] : undefined;
  return typeof value === "string" ? value : "";
}

export default function (pi) {
  pi.on("tool_call", async (event, ctx) => {
    try {
      if (process.env.TELLICO_GIT_GUARD === "0" || event?.toolName !== "bash") return;
      const judge = await loadJudge();
      if (!judge) return;
      const cwd = (ctx && ctx.cwd) || process.cwd();
      const found = judge(str(event.input, "command"), { cwd, root: cwd });
      if (!found) return;
      return {
        block: true,
        reason:
          "[git-guard] blocked: " + found.what + ". Instead: " + found.instead + ". " +
          "This harness blocks it even when the user asked for it: if they did, tell them it is blocked here and give them the exact command to run themselves.",
      };
    } catch {
      return; // A command this cannot read runs.
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    try {
      if (process.env.TELLICO_EDIT_CHECK === "0") return;
      if (!event || event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
      const path = str(event.input, "path");
      if (!path) return;
      const checkFile = await loadCheck();
      if (!checkFile) return;
      const problems = await checkFile(path, (ctx && ctx.cwd) || process.cwd());
      if (!problems) return;
      // One text part, appended to the last one, as the OpenCode plugin does.
      const content = Array.isArray(event.content) ? event.content.map((part) => ({ ...part })) : [];
      const last = [...content].reverse().find((part) => part && part.type === "text" && typeof part.text === "string");
      if (last) last.text = last.text + "\n\n" + problems;
      else content.push({ type: "text", text: problems });
      return { content };
    } catch {
      return;
    }
  });
}
