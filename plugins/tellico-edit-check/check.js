// The checkers behind tellico-edit-check: which one fits a file, and what it
// says. checkFile resolves to "" when the file is clean or nothing fits, and
// to the block to append otherwise. Nothing here throws.

import { execFile } from "node:child_process";
import { accessSync, constants, openSync, readSync, closeSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, extname, isAbsolute, join, resolve } from "node:path";

const TIMEOUT_MS = 5000;
const MAX_LINES = 20;
const MAX_LINE_CHARS = 300;
const MAX_JSON_BYTES = 8 * 1024 * 1024;

function run(command, args, cwd) {
  return new Promise(done => {
    try {
      execFile(command, args, {
        cwd,
        timeout: TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1", LC_ALL: "C" },
      }, (error, stdout, stderr) => {
        if (!error) return done({ code: 0, out: String(stdout) + String(stderr) });
        // Not installed, killed by the timeout, or otherwise not an answer.
        if (typeof error.code !== "number" || error.killed) return done(null);
        done({ code: error.code, out: String(stdout) + String(stderr) });
      });
    } catch {
      done(null);
    }
  });
}

export function onPath(name) {
  for (const dir of String(process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // Not here.
    }
  }
  return false;
}

function firstLine(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(128);
    const n = readSync(fd, buffer, 0, 128, 0);
    return buffer.subarray(0, n).toString("utf8").split("\n")[0];
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

// The checker for a file: "python", "node", "json", "sh", "bash", "yaml" or "".
export function kindOf(path) {
  const ext = extname(path).toLowerCase();
  if (ext === ".py") return "python";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "node";
  if (ext === ".json") return "json";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  if (ext === ".bash") return "bash";
  if (ext === ".sh" || ext === "") {
    const shebang = firstLine(path);
    if (/^#!.*\bbash\b/.test(shebang)) return "bash";
    if (/^#!\s*\/(usr\/)?bin\/(env\s+)?(sh|dash)\b/.test(shebang)) return "sh";
    if (/^#!/.test(shebang)) return "";
    return ext === ".sh" ? "sh" : "";
  }
  return "";
}

// Comments and trailing commas removed, string contents kept: JSONC such as
// tsconfig.json or .vscode/settings.json is legal there and must not be
// reported as broken JSON.
function stripJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function checkJson(path) {
  let text;
  try {
    if (statSync(path).size > MAX_JSON_BYTES) return "";
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  if (!text.trim()) return "";
  try {
    JSON.parse(text);
    return "";
  } catch (error) {
    try {
      JSON.parse(stripJsonc(text));
      return ""; // JSON with comments, on purpose.
    } catch {
      // Really broken.
    }
    // V8 quotes the text around the error across several lines; keep it on one.
    let message = String((error && error.message) || error).replace(/\s*\n\s*/g, " ");
    const at = message.match(/at position (\d+)/);
    if (at && !/line \d+/.test(message)) {
      const before = text.slice(0, Number(at[1]));
      const line = before.split("\n").length;
      message += " (line " + line + ")";
    }
    return message;
  }
}

const PY_COMPILE = [
  "import sys",
  "p = sys.argv[1]",
  "try:",
  "    compile(open(p, 'rb').read(), p, 'exec')",
  "except SyntaxError as e:",
  "    print('%s:%s:%s: %s: %s' % (p, e.lineno, e.offset, type(e).__name__, e.msg))",
  "    if e.text: print('    ' + e.text.rstrip())",
  "    sys.exit(1)",
  "except ValueError as e:",
  "    print('%s: %s' % (p, e))",
  "    sys.exit(1)",
].join("\n");
// Run isolated (-I): with -c, Python otherwise puts the working directory
// first on sys.path, so "import yaml" would run a yaml.py or yaml/ from the
// repository being edited, with this process's environment and keys. -I also
// drops the user's site-packages, where PyYAML is often installed, so that
// directory is appended back -- after the standard library, and never the
// project's.
const YAML_PARSE = [
  "import sys, site",
  "try:",
  "    sys.path.append(site.getusersitepackages())",
  "except Exception:",
  "    pass",
  "try:",
  "    import yaml",
  "except Exception:",
  "    sys.exit(0)",
  "class L(yaml.SafeLoader): pass",
  "L.add_multi_constructor('', lambda loader, suffix, node: None)",
  "try:",
  "    list(yaml.load_all(open(sys.argv[1], 'rb'), Loader=L))",
  "except yaml.YAMLError as e:",
  "    print(e)",
  "    sys.exit(1)",
].join("\n");

async function problemsFor(kind, path, cwd) {
  switch (kind) {
    case "python": {
      // compile() rather than py_compile: the same parse, no __pycache__ left
      // in the user's tree.
      const compiled = await run("python3", ["-I", "-c", PY_COMPILE, path], cwd);
      if (compiled && compiled.code === 1) return compiled.out;
      if (compiled && compiled.code !== 0) return "";
      if (!compiled || !onPath("ruff")) return "";
      const ruff = await run("ruff", ["check", "--isolated", "--no-cache", "--quiet", "--output-format", "concise",
        "--select", "E9,F63,F7,F82", path], cwd);
      return ruff && ruff.code === 1 ? ruff.out : "";
    }
    case "node": {
      const checked = await run("node", ["--check", path], cwd);
      if (!checked || checked.code === 0) return "";
      // JSX in a .js file is not a syntax error for the project's own build.
      if (/Unexpected token '<'/.test(checked.out)) return "";
      return checked.out.split("\n").filter(line => !/^\s+at |^Node\.js v/.test(line)).join("\n");
    }
    case "json":
      return checkJson(path);
    case "sh":
    case "bash": {
      const checked = await run(kind, ["-n", path], cwd);
      return checked && checked.code !== 0 ? checked.out : "";
    }
    case "yaml": {
      const parsed = await run("python3", ["-I", "-c", YAML_PARSE, path], cwd);
      return parsed && parsed.code === 1 ? parsed.out : "";
    }
    default:
      return "";
  }
}

export function format(shown, full, text) {
  // Checkers name the absolute path; the agent knows the file by the one it gave.
  const lines = String(text).split(full).join(shown).split("\n").map(line => line.trimEnd()).filter(Boolean)
    .map(line => line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS - 3) + "..." : line);
  if (!lines.length) return "";
  const kept = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) kept[MAX_LINES - 1] = "... (" + (lines.length - MAX_LINES + 1) + " more lines)";
  return "Problems in " + shown + " after this edit:\n" + kept.join("\n");
}

export async function checkFile(path, cwd) {
  try {
    const full = isAbsolute(path) ? path : resolve(cwd || process.cwd(), path);
    try {
      if (!statSync(full).isFile()) return "";
    } catch {
      return "";
    }
    const kind = kindOf(full);
    if (!kind) return "";
    const problems = await problemsFor(kind, full, cwd || process.cwd());
    return problems ? format(path || basename(full), full, problems) : "";
  } catch {
    return "";
  }
}
