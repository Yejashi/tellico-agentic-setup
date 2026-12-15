// Gives each session a short orientation entry about its working directory:
// git branch and a count of uncommitted files, the progress file, nested AGENTS.md files,
// and the project's own test, lint, typecheck and build commands.
//
// Why: the first turns of a session in an unfamiliar repository go on
// orientation -- README, manifest, CI files, git status -- and on this model
// each of those is a full round trip on a shared slot. Mined sessions showed
// leads and workers re-discovering the same check commands, guessing them
// ("pytest" in a repo that runs "uv run pytest", "npm test" under pnpm), and
// starting edits without looking at the tree's state, which is how a user's
// uncommitted work gets overwritten. The core prompt (section 3.2) tells the
// agent to use "an orientation entry (detected test, lint and build commands,
// branch, a count of uncommitted files)" when it has one and to look up only
// the rest; section 14.1 still has it run git status --short before editing.
//
// How: on a session's first prompt this detects (detect.js) and puts the
// block with session.instructions.entry.put under key "tellico.project".
// OpenCode 2.5.0 renders it as a context entry after <env> in the system
// message, already in the first request when put from the prompt hook, and
// sends any later change as a <system-update> message rather than rewriting
// the system text (verified 2026-12-15). So it costs nothing until a session
// starts, about 250 tokens at most then, and it is put once: a session that
// already carries the same value (resumed in a new process) gets nothing new.
//
// Never throws: any failure puts nothing, and the agent orients as before.
// TELLICO_ORIENTATION=0 turns it off.

import { detect } from "./detect.js";

const KEY = "tellico.project";
const MAX_REMEMBERED = 2000;
const seen = new Map(); // sessionID -> the value put, or null while detecting

function remember(sessionID, value) {
  seen.set(sessionID, value);
  if (seen.size > MAX_REMEMBERED) seen.delete(seen.keys().next().value);
}

async function directoryOf(context, sessionID) {
  try {
    const info = await context.session.get({ sessionID });
    const dir = info && ((info.location && info.location.directory) || info.directory);
    if (typeof dir === "string" && dir) return dir;
  } catch {
    // Fall back to the location this plugin instance serves.
  }
  const dir = context.location && context.location.directory;
  return typeof dir === "string" ? dir : "";
}

async function current(entry, sessionID) {
  if (typeof entry.list !== "function") return undefined;
  try {
    const listed = await entry.list({ sessionID });
    const items = Array.isArray(listed) ? listed : (listed && (listed.entries || listed.data)) || [];
    const found = Array.isArray(items) ? items.find(item => item && item.key === KEY) : undefined;
    return found ? found.value : undefined;
  } catch {
    return undefined;
  }
}

async function orient(context, event) {
  if (process.env.TELLICO_ORIENTATION === "0") return;
  const sessionID = event && event.sessionID;
  if (typeof sessionID !== "string" || !sessionID || seen.has(sessionID)) return;
  remember(sessionID, null);
  const entry = context.session && context.session.instructions && context.session.instructions.entry;
  if (!entry || typeof entry.put !== "function") return;
  const value = await detect(await directoryOf(context, sessionID));
  if (!value) return;
  if ((await current(entry, sessionID)) === value) {
    remember(sessionID, value);
    return;
  }
  await entry.put({ sessionID, key: KEY, value });
  remember(sessionID, value);
}

async function setup(context) {
  let registration;
  try {
    registration = await context.session.hook("prompt", async (event) => {
      try {
        await orient(context, event);
      } catch {
        // Nothing is put; the session orients itself.
      }
    });
  } catch {
    return () => {};
  }
  return () => {
    try {
      if (registration && typeof registration.dispose === "function") registration.dispose();
    } catch {
      // Nothing to undo.
    }
  };
}

export default {
  id: "tellico-orientation",
  setup,
};
