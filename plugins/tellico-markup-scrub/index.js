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
  return () => {
    after.dispose();
    before.dispose();
  };
}

export default {
  id: "tellico-markup-scrub",
  setup,
};
