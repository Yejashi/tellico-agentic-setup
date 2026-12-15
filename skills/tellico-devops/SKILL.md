---
name: tellico-devops
description: "Load when writing or fixing Dockerfiles, docker compose files, CI workflows (GitHub Actions, GitLab CI), systemd units or timers, nginx or Caddy configs, Makefiles, or shell scripts that deploy or operate services."
---

# Infrastructure and deployment files

Configuration is code that usually fails only when it runs somewhere else. Validate it with the tool that will read it, keep secrets out of it, and get the user's approval before anything destructive or system-wide.

1. **Validate before and after every change with the consuming tool's own checker.** Reading a config is not checking it. Find what is available first (`command -v docker hadolint actionlint yamllint shellcheck nginx caddy systemd-analyze`).
   - POSIX shell: `sh -n script.sh`, then `shellcheck -s sh script.sh` (it flags bashisms such as `==` inside `[ ]`). Bash scripts: `bash -n` and `shellcheck -s bash`.
   - YAML syntax: `python3 -c "import sys, yaml; [list(yaml.safe_load_all(open(f))) for f in sys.argv[1:]]" a.yml b.yml` (the `_all` form accepts multi-document files); `yamllint` if installed.
   - GitHub Actions: `actionlint` if installed; otherwise the YAML check, then run each step's commands locally.
   - Dockerfile: `hadolint Dockerfile` if installed; then `docker build --progress=plain -t test:local .` and a smoke run, `docker run --rm test:local app --version`.
   - Compose: `docker compose config --quiet` validates and resolves variables.
   - systemd: `systemd-analyze verify ./app.service`. Read its output, not just the exit code: an invalid `Restart=` value was reported but the command still exited 0 (checked).
   - nginx: `nginx -t -c /absolute/path/nginx.conf`. Caddy: `caddy validate --config Caddyfile --adapter caddyfile`.
   - Makefile: `make -n target` prints the commands without running them. JSON: `python3 -m json.tool file.json > /dev/null` or `jq . file.json > /dev/null`.
   When a validator is missing or needs root, say which check you could not run; do not report the file as validated.

2. **Ask before anything destructive or system-wide.** These need the user's explicit approval: `docker compose down -v`, `rm -rf` on data or volume directories, stopping or restarting a service the user did not name, edits under `/etc`, firewall changes, killing processes you did not start. `docker system prune`, `docker volume rm` and `git push --force` are blocked by the harness even with approval: if the user wants one, give them the exact command to run themselves. Check for root early with `sudo -n true 2>/dev/null && echo sudo-ok || echo needs-password`. If root is needed and not available, write out the exact commands for the user at the start instead of discovering it halfway through; several past sessions hit "sudo needs a password" late and then polled for packages the user had not yet installed.

3. **Keep secrets out of files and logs.** No keys, tokens or passwords in Dockerfiles, compose files, CI YAML, unit files or images. Use an environment file with mode 600 (`EnvironmentFile=` in systemd, `env_file:` in compose), CI secrets (`${{ secrets.NAME }}` in GitHub Actions) or docker secrets. Do not dump process environments (`/proc/PID/environ`, `env` of a running service); doing so once put a server password into a transcript. Avoid `set -x` around commands that carry secrets.

4. **Dockerfiles:** pin the base image tag (never `latest`); use multi-stage builds; order layers for the cache (copy the lockfile, install dependencies, then copy the source); add a `.dockerignore`; run as a non-root `USER`; install with `--no-install-recommends` and remove apt lists in the same `RUN`; prefer `COPY` to `ADD`; use exec form, `CMD ["app", "--serve"]`. Prove the image works by running it, not only by building it.

5. **CI workflows:** reproduce the failing step locally with the same commands first. Read the failure with `gh run list --limit 5` and `gh run view RUN_ID --log-failed | tail -n 80`. Pin action versions (a tag or a commit SHA), set `permissions:` to the least needed, key caches on the lockfile hash, and check every matrix entry, not only the one you run locally.

6. **systemd units:** absolute paths in `ExecStart=`; the right `Type=` (`simple`, `exec`, `notify` or `oneshot`); `Restart=on-failure` with `RestartSec=`; `WorkingDirectory=` and `User=` where relevant. After an edit: `systemctl --user daemon-reload && systemctl --user restart app && systemctl --user status app --no-pager` (drop `--user` for system units, which need root), then `journalctl --user -u app -n 50 --no-pager`. Timers: `systemctl --user list-timers`.

7. **Reverse proxies:** reload rather than restart when the server supports it. More specific routes must come before catch-alls (Caddy `handle` blocks, nginx `location` precedence). After a reload, test the real routes with curl: `curl -sSI https://host/path` for status and headers, `-L` to follow redirects, `-v` for TLS details.

8. **Shell scripts:** a `#!/bin/sh` script must be POSIX: no arrays, no `[[ ]]`, no `local`, no `${var,,}`. Quote every expansion, use `command -v` rather than `which`, and follow the repository's own dialect rules. Check with step 1's commands after each edit.

9. **One change at a time, with a way back.** Copy a live config before editing it (`D=/tmp/opencode/$OPENCODE_SESSION_ID; mkdir -p $D; cp app.conf $D/app.conf.bak`, and name that path in your report), change one service or file, validate, reload, test, then move on. Know the rollback before applying.

10. **Report:** what changed, each validator you ran with its result, the service's status and recent log lines after the change, backup paths, the checks you could not run and why (tool missing, root needed), and any commands the user has to run themselves.
