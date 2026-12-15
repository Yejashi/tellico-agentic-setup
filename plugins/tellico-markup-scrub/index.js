// Defuses literal tool-call markup in tool results before the model reads it.
//
// llama.cpp's tool-call parsing for Qwen-family templates starts on literal
// text: the grammar is triggered by the opening tool_call tag (and, for the
// XML calling format, the function= and parameter= tags). When such text
// sits in the context -- a source file of a tool-calling library, a test
// fixture, a web page about the format -- the model tends to reproduce it,
// the lazy grammar fires on prose, and the request ends in a malformed call
// or a parse error
// (ggml-org/llama.cpp#32853, unfixed as of 2026-12-15). The prompts and skills
// here already never carry that markup; this covers what tools bring in.
//
// So in execute.after for the tools that return outside text (read, grep,
// shell, webfetch, websearch) every occurrence of those four strings gets a
// zero-width space after its "<". The model still reads the same characters,
// but the byte sequence no longer matches.
//
// The model may copy a defused string back into an edit's oldString or a
// grep pattern, where the zero-width space would make it match nothing. So
// execute.before removes exactly the inserted character from those four
// forms in edit, write and shell arguments, putting back the bytes that are
// really in the file. A zero-width space anywhere else is left alone.
//
// execute.after does not see everything that reaches the model. On 2.5.0 a
// background shell command (background: true, or one that outlived its
// timeout) gets only an acknowledgement there; its output arrives later as a
// <background-result kind="shell"> user message, and a worker's report as
// one of kind "subagent". So the context hook also scrubs the text of every
// message in the outgoing request. Changes made there reach the wire and are
// never stored (verified on 2.5.0), and the scrub is deterministic, so a
// request's bytes are the same each time and the prompt cache still holds.
// Parts are replaced by scrubbed copies rather than edited in place.
//
// Never throws: on anything unexpected the result passes through unchanged.

const ZWSP = "​";
// Spelled in pieces so that this file, read by an agent, carries none of them.
const LT = "<";
const MARKERS = [LT + "tool_call>", LT + "/tool_call>", LT + "function=", LT + "parameter="];
const SCRUB_RE = /<(?=\/?tool_call>|function=|parameter=)/g;
const UNSCRUB_RE = /<​(?=\/?tool_call>|function=|parameter=)/g;
const OUTPUT_TOOLS = new Set(["read", "grep", "shell", "bash", "webfetch", "websearch"]);
const INPUT_TOOLS = new Set(["edit", "write", "shell", "bash", "grep", "multiedit"]);
const INPUT_KEYS = ["oldString", "newString", "content", "command", "pattern", "old_string", "new_string"];

function hasMarker(text) {
  return typeof text === "string" && MARKERS.some(m => text.includes(m));
}

function scrubText(text) {
  return hasMarker(text) ? text.replace(SCRUB_RE, LT + ZWSP) : text;
}

function unscrubText(text) {
  return typeof text === "string" && text.includes(ZWSP) ? text.replace(UNSCRUB_RE, LT) : text;
}

// The model reads result.content when it has any parts and result.output
// otherwise (OpenCode 2.5.0); both are covered.
function scrubResult(result) {
  if (!result || typeof result !== "object") return;
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part && part.type === "text" && hasMarker(part.text)) part.text = scrubText(part.text);
    }
  }
  if (hasMarker(result.output)) result.output = scrubText(result.output);
  else if (result.output && typeof result.output === "object" && hasMarker(result.output.content)) {
    result.output.content = scrubText(result.output.content);
  }
}

// A tool result inside a request message: { type, value } with a string
// value, or a "content" list of text items (the AI SDK's tool-result output).
function scrubOutput(output) {
  if (typeof output === "string") return scrubText(output);
  if (!output || typeof output !== "object") return output;
  if (typeof output.value === "string" && hasMarker(output.value)) return { ...output, value: scrubText(output.value) };
  if (Array.isArray(output.value)) {
    let changed = false;
    const value = output.value.map(item => {
      if (item && typeof item.text === "string" && hasMarker(item.text)) { changed = true; return { ...item, text: scrubText(item.text) }; }
      return item;
    });
    return changed ? { ...output, value } : output;
  }
  return output;
}

function scrubPart(part) {
  if (!part || typeof part !== "object") return part;
  if ((part.type === "text" || part.type === "reasoning") && hasMarker(part.text)) return { ...part, text: scrubText(part.text) };
  if (part.type === "tool-result") {
    let next = part;
    for (const key of ["result", "output"]) {
      if (!(key in part)) continue;
      const scrubbed = scrubOutput(part[key]);
      if (scrubbed !== part[key]) next = { ...next, [key]: scrubbed };
    }
    return next;
  }
  return part;
}

function scrubMessages(messages) {
  if (!Array.isArray(messages)) return;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || typeof message !== "object") continue;
    if (typeof message.content === "string") {
      if (hasMarker(message.content)) messages[i] = { ...message, content: scrubText(message.content) };
    } else if (Array.isArray(message.content)) {
      let changed = false;
      const content = message.content.map(part => {
        const next = scrubPart(part);
        if (next !== part) changed = true;
        return next;
      });
      if (changed) messages[i] = { ...message, content };
    }
  }
}

async function setup(context) {
  const after = await context.tool.hook("execute.after", (event) => {
    try {
      if (!event || event.status !== "completed" || !OUTPUT_TOOLS.has(event.tool)) return;
      scrubResult(event.result);
    } catch {
      // Leave the result as it was.
    }
  });
  const before = await context.tool.hook("execute.before", (event) => {
    try {
      if (!event || !INPUT_TOOLS.has(event.tool)) return;
      const input = event.input;
      if (!input || typeof input !== "object") return;
      for (const key of INPUT_KEYS) {
        if (typeof input[key] === "string") input[key] = unscrubText(input[key]);
      }
    } catch {
      // Leave the arguments as they were.
    }
  });
  let request = null;
  try {
    if (context.session && typeof context.session.hook === "function") {
      request = await context.session.hook("context", (event) => {
        try {
          scrubMessages(event && event.messages);
        } catch {
          // Leave the request as it was.
        }
      });
    }
  } catch {
    request = null;
  }
  return () => {
    after.dispose();
    before.dispose();
    try { if (request && typeof request.dispose === "function") request.dispose(); } catch { /* Shutting down. */ }
  };
}

export default {
  id: "tellico-markup-scrub",
  setup,
};
