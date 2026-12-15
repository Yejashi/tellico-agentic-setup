---
name: tellico-writing
description: "Load when writing or editing a README, user or developer documentation, a changelog entry, a commit message or a pull request description."
---

# Writing docs, commits and PR descriptions

Readers copy commands from docs and trust what commit messages say. Write in the project's voice, and make every factual line something you checked.

1. **Match the existing voice and format before writing a word.** Read two or three neighbouring documents, or the recent history for commits: `git log --oneline -15` and `git log -5 --format='%s%n%n%b'`. Copy the heading style, tense, person, length, line wrapping, use of emoji (usually none), and the commit subject convention (plain imperative such as "Fix parsing of empty headers", or Conventional Commits such as "fix(parser): ..."). If the repository has a contributing guide or instructions file, its rules win.

2. **Verify every command, path, flag, URL, version and number you write.**
   - Run each command you document (for destructive ones, check `--help` instead) and make sure the output you show is the output you got.
   - Paths: `ls path`. Flags: `tool --help | rg -- '--flag'`. Versions: the lockfile, `tool --version` or the package metadata.
   - URLs: `curl -sIL -o /dev/null -w '%{http_code}\n' URL` should print 200.
   - Relative links in Markdown: [shell: rg -o --no-filename '\]\(([^)#]+)' -r '$1' README.md | rg -v '^(https?:|mailto:)' | while read -r p; do [ -e "$p" ] || echo "missing: $p"; done]
   A wrong install command is worse than none. If something cannot be checked here (needs credentials, other hardware, a paid service), say so in the text or in your report.

3. **Do not invent.** No features, options, benchmarks, compatibility claims or citations that you have not seen in the code or measured. If you did not measure it, do not give a number.

4. **Lead with what the reader needs.** A README usually runs: what it is (one or two sentences), install, a quick start that works when pasted, usage with a real example and its real output, configuration, troubleshooting, then contributing and license. Reference docs: one topic per section, the common case first, every option with its type, default and an example.

5. **Write plainly.** Short sentences, active voice, concrete nouns. Define a term once and use it consistently. Cut marketing words ("powerful", "seamless", "blazing fast") and filler ("It is worth noting that"). Prefer an example to an abstraction. Put code and commands in fenced blocks with a language tag, and show expected output where it helps.

6. **Commit messages** describe what changed and why, taken from the staged diff (`git diff --cached --stat`, `git diff --cached`), not from your memory of the plan. Subject: imperative mood, about 72 characters at most, no trailing period. Body, wrapped near 72 columns: the reason for the change, user-visible effects, anything breaking and how to migrate. Mention tests only if you ran them on this exact state, and say which. Follow any trailer or attribution rules the repository or user gives. Commit only when the user asked for a commit.

7. **Pull request descriptions:** a summary of what and why in one to three bullets; the changes, grouped; testing with the exact commands you ran and their results; risks and how to roll back; linked issues. Write the body to a file and pass it with `gh pr create --title "..." --body-file /tmp/opencode/$OPENCODE_SESSION_ID/pr.md` to avoid shell-quoting damage (the write tool needs the literal path, which `echo /tmp/opencode/$OPENCODE_SESSION_ID` prints), and check it afterwards with `gh pr view --json title,body`.

   A commit message in that shape:
   ```
   Retry uploads on HTTP 429 with backoff

   Uploads to the archive failed outright when the server rate-limited
   us, which aborted bulk runs after a few hundred files. Retry up to
   five times with exponential backoff, honouring Retry-After when the
   server sends it.

   Tested: python3 -m pytest -q tests/test_upload.py (12 passed).
   ```

8. **Changelogs:** follow the file's existing format (often Keep a Changelog, with an Unreleased section); one entry per user-visible change, in user-facing language, with the issue or PR reference if the file uses them.

9. **Docs that live with code:** docstrings and comments say why and state the contract (inputs, outputs, errors, units), not what the next line does. Update docs in the same change as the behaviour, then search for stale references: `rg -n 'old_flag|OldName' README.md docs/`.

10. **Before finishing, re-read the file as the reader will.** Check that the heading levels nest, code fences are balanced (``rg -c '^\s*`{3}' README.md`` must print an even number), links resolve (step 2), and the length fits the request. Keep generated docs short; the user can ask for more.

## Example

Asked to document a new `--dry-run` flag, first read how the README describes the other flags and copy that table format. Confirm the flag exists and what it prints: [shell: ./tool --help | rg -- '--dry-run'] and [shell: ./tool sync --dry-run ./sample | head -n 5]. Paste the real output into the example, not the output you expected. Then run the link and fence checks from steps 2 and 10, and make the commit message describe the documentation change on its own, without claiming the feature was tested unless you ran its tests.
