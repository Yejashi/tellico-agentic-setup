---
name: tellico-research
description: "Load when the answer depends on facts outside the repository: an unfamiliar library or API, a standard, protocol, file format or published algorithm, an error message to look up, version or release questions, or anything on GitHub."
---

# Looking things up

Your memory is a hint, not a source. Specialist conventions recalled from memory (a file format's byte order, a protocol's escaping rule, a domain's numbering convention) have sunk whole tasks in runs that made no searches at all. Look the fact up, pin the version, and confirm it by running code. Use the web only for what the installed source, the repository's own usage and `--help` cannot settle.

1. **Decide what you need and where it is authoritative.** Best first: the source code of the installed version; the official docs for that version; the project's own repository (changelog, issues, tests); then everything else. For standards, protocols, file formats, encodings and published algorithms, find the primary document or the reference implementation before you implement.

2. **Read what is installed first: it is the truth for this project.**
   - Python: [shell: python3 -c "import pkg; print(pkg.__version__, pkg.__file__)"], `python3 -m pip show -f pkg`, then search the package directory: `rg -n "def target_name" "$(python3 -c 'import pkg, os; print(os.path.dirname(pkg.__file__))')"`. In a project with a virtualenv use its interpreter (`.venv/bin/python` or `uv run python`).
   - Node: `npm ls pkg`, then `node_modules/pkg/package.json` ("version", "exports", "types") and the type declarations for signatures: `rg -n "export (declare )?function target" node_modules/pkg -g '*.d.ts'`.
   - Rust: [shell: cargo metadata --format-version 1 | jq -r '.packages[] | select(.name=="serde") | .manifest_path'] gives the crate's directory; its sources sit beside that Cargo.toml (under `~/.cargo/registry/src/` for registry crates).
   - Go: `go list -m -f '{{.Dir}}' example.com/mod`, then search that directory; `go doc pkg.Symbol` for a quick signature.
   - Command-line tools: `tool --version`, `tool --help`, `man tool`.
   Read large files in windows (`sed -n '200,260p' file`, or read with offset and limit) after locating the symbol with rg.

3. **On the web, search first and fetch only URLs from the results.** [websearch: "requests" Session mount HTTPAdapter max_retries 2.32], then [webfetch: the exact docs or repository URL that came back]. Do not construct URLs from memory: in past sessions about one fetch in seven was a 404 on a guessed documentation path. Put the library name, the version and any exact error text in quotes in the query. When a page is large, the full result is saved to a file; search that file with rg instead of fetching again. If a site refuses (403, 418, 429), switch source (the project's repository, an API, a mirror) rather than retrying the same URL. For files in a GitHub repository, raw URLs are reliable: `https://raw.githubusercontent.com/OWNER/REPO/TAG/path/to/file`.

4. **Library documentation through Context7 (no key, plain HTTP).** Two calls:
   ```
   curl -fsS 'https://context7.com/api/v2/libs/search?libraryName=next.js&query=generateStaticParams' \
     | jq -r '.results[:5][] | "\(.id)  score=\(.benchmarkScore)  versions=\(.versions[:6] | join(","))"'
   curl -fsS 'https://context7.com/api/v2/context?libraryId=/vercel/next.js/v13.5.11&query=generateStaticParams&type=txt' | head -c 8000
   ```
   Pick the id with the best score whose source is official; if its `versions` list contains the installed version, append it to the id as shown. Ask about one concept per query. If the answer begins "Library X has moved to Y", use the new id. It is a community index: confirm anything load-bearing against the installed source or the official docs. If it is rate-limited or empty, fall back to step 3.

5. **Package registries for versions and requirements.**
   - PyPI: `curl -fsS https://pypi.org/pypi/requests/json | jq -r '.info.version, .info.requires_python'`
   - npm: `npm view express version engines`
   - crates.io (needs a User-Agent): `curl -fsS -A 'research-script' https://crates.io/api/v1/crates/serde | jq -r .crate.max_stable_version`
   - Go: `go list -m -versions example.com/mod`

6. **GitHub through the gh CLI, always with `--json` and `--jq` so output stays small.** Check `gh auth status` first; without a login, use `curl` on `https://api.github.com/...` (limited to about 60 requests an hour).
   - `gh repo view OWNER/REPO --json defaultBranchRef,latestRelease`
   - `gh release list -R OWNER/REPO --limit 5`
   - `gh api 'repos/OWNER/REPO/contents/path/file.py?ref=v1.2.3' --jq .content | base64 -d` for one file at a tag
   - `gh search issues --repo OWNER/REPO "exact error text" --json number,title,state,url --limit 10`
   - `gh issue view 123 -R OWNER/REPO --json title,body,state`
   - `gh api 'search/code?q=repo:OWNER/REPO+SymbolName' --jq '.items[].path'`
   - For reading a lot of a repository: `git clone --depth 1 --branch v1.2.3 https://github.com/OWNER/REPO /tmp/opencode/$OPENCODE_SESSION_ID/src-REPO`, then rg in it.

7. **Pin and cite.** For every fact you rely on, note the URL and the version, tag or commit it applies to. In code, put a one-line source comment next to non-obvious constants and tables. In an answer, put the URL beside the claim and separate what you verified (fetched, read in source, ran) from what you infer. When sources disagree, say so and cite both instead of silently picking one; prefer the most recent authoritative one and say why.

8. **Confirm by running.** After reading, check the behaviour against the installed version with a one-line probe, for example [shell: python3 -c "import json; print(json.dumps({'a': 1}, separators=(',', ':')))"]. Documentation for a different version is a common source of invented or renamed APIs. If the probe contradicts the docs, the probe wins for this project.

9. **Stop when it is answered.** A focused lookup is one search and one to three fetches; stop as soon as a primary source answers it. A broad survey may take more, but each further fetch should answer something the earlier ones did not. If the same query has failed twice, change the source or the angle rather than repeating it, and report what remains unknown.
