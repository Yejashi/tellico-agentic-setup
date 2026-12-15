---
name: tellico-long-jobs
description: "Load before starting work that may run longer than about two minutes or use a lot of disk, memory or bandwidth: builds, large downloads or uploads, bulk file operations, data processing, long test or benchmark runs."
---

# Long-running jobs

Past sessions show the failure modes: a download left running for over ten minutes until the user interrupted it, a bulk job that ran the machine out of memory, more than a hundred `sleep`-polling commands, a user asking "Progress?" five times, and turns ending with "expect the full set over the next several hours" while nothing was running. The user's own request after that was: evaluate what you are doing first, then put guardrails on it. These steps are those guardrails.

1. **Estimate before starting.** Count the work and time a sample:
   - size: `find books -name '*.epub' | wc -l`, `wc -l input.csv`, `du -sh data/`, `curl -sIL URL | rg -i content-length`;
   - rate: time one item or a small batch (`time ./convert one.epub`) and multiply;
   - headroom: `df -h .`, `free -g`, `nproc`.
   If the estimate is over about ten minutes, tell the user the number and the plan before committing to it, and prefer an approach that does less work (filtering first, incremental builds, an API that returns only what you need).

2. **Pilot on a few items, check them, then scale.** Run 1 to 10 items, open the outputs and check them (counts, sizes, a sample read by eye or by script). A bug found on item 3 costs seconds; found on item 3,000 it costs hours.

3. **Put a budget on every command.**
   - time: `timeout 20m make -j4`; network: `curl --max-time 300 --retry 3 -C - -o file URL` or `wget -c URL`;
   - parallelism: a fixed cap below the core count, such as `xargs -P 4` or `make -j4`, not unbounded fan-out;
   - memory: `systemd-run --user --scope -p MemoryMax=4G -p MemorySwapMax=0 cmd` (the job is killed with exit 137 instead of the machine swapping to death), or `prlimit --as=$((4*1024*1024*1024)) cmd` (allocations fail, Python raises MemoryError). Prefer the systemd form for Go, Java and Node programs, which reserve large address spaces up front.

4. **Run it with the shell tool's `background` option, its output in a log.** Scratch files (logs, pid files, probes, screenshots) go in your session's own directory, so they never collide with another agent's: begin a shell command that uses it with `D=/tmp/opencode/$OPENCODE_SESSION_ID; mkdir -p $D;`. The read tool does not expand variables; `echo $D` prints the full path.
   - A job that ends by itself: [shell, background, timeout 7200000, workdir /work: D=/tmp/opencode/$OPENCODE_SESSION_ID; mkdir -p $D; make -j4 > $D/build.log 2>&1; echo "exit=$?" >> $D/build.log]. A background command is stopped when its `timeout` expires, so set it above the expected run time (here two hours). The harness sends a `<background-result>` when it ends.
   - A server: the same, with `cmd > $D/dev.log 2>&1 & echo $! > $D/dev.pid; wait` and no `timeout`, which would stop the server when it expired (the tellico-frontend skill has the full start, wait and stop recipe). Check it with `kill -0 $(cat $D/dev.pid) && echo running`.
   - A job the user explicitly wants to outlive the session: `setsid nohup ./run_job.sh > ~/job.log 2>&1 & echo $! > ~/job.pid`, with the log somewhere the user will find it. The harness no longer tracks it, so no completion notice arrives; tell the user the pid and log, and that `kill -- -$(cat ~/job.pid)` stops it with its children.
   Only stop processes you started, by pid; never `pkill -f` a broad pattern.

5. **Make progress visible as counts.** Have the job print a progress line every N items (`print(f"[progress] {i}/{total} ok={ok} failed={failed}", flush=True)`), then read only the tail: `tail -n 5 $D/job.log`, `rg -c '^OK' $D/job.log`. Report like "412 of 1,380 files converted, 3 failed, about 25 minutes left at the current rate", never just "still working".

6. **Wait on conditions, with a bound, instead of sleep calls.** If you can end your turn, do: the `<background-result>` wakes you when the job ends. If ending your turn delivers your final report (you are a worker, or this is a one-shot run), never end it on a running job; wait inside the turn instead. Either way, when you need the result before continuing and have nothing else useful to do, wait once with a bounded loop, and give the call a shell `timeout` above the loop's own bound, because a foreground call moves to the background at its timeout (two minutes by default): [shell, timeout 660000: D=/tmp/opencode/$OPENCODE_SESSION_ID; for i in $(seq 60); do rg -q '^exit=' $D/build.log && break; sleep 10; done; tail -n 20 $D/build.log]. Never issue repeated `sleep 60` calls. Do other independent work while a background job runs.

7. **Make it resumable.** Process items in a fixed (sorted) order, idempotently: skip items whose finished output already exists, write each output to a temporary name and rename it into place (rename is atomic, so a half-written file never looks finished), and append each finished item to a manifest. Keep the manifest beside the outputs, not in the session scratch directory, so a later session can resume:
   ```
   import os, sys
   items = sorted(p.strip() for p in open("out/_items.txt") if p.strip())
   done = set(open("out/_done.txt").read().split("\n")) if os.path.exists("out/_done.txt") else set()
   for i, src in enumerate(items, 1):
       if src in done:
           continue
       out = os.path.join("out", os.path.basename(src) + ".txt")
       try:
           convert(src, out + ".tmp")
           os.replace(out + ".tmp", out)
           with open("out/_done.txt", "a") as f:
               f.write(src + "\n")
       except Exception as e:
           with open("out/_failed.txt", "a") as f:
               f.write(f"{src}\t{e}\n")
       if i % 50 == 0:
           print(f"[progress] {i}/{len(items)}", flush=True)
   ```
   An interruption, timeout, restart or crash then loses one item, not the whole run. Downloads resume with `curl -C -` or `wget -c`. Split huge inputs into chunks (`split -l 100000 big.csv part_`) and write one result per chunk.

8. **Stream instead of loading everything.** Read large files line by line or in chunks (`pandas.read_csv(path, chunksize=100_000)`, or query the file in place with DuckDB). Never print bulk output into the conversation: redirect it to files and show summaries (`tail`, `wc -l`, `sort | uniq -c`).

9. **Builds.** Use the project's incremental build and keep the job count moderate (`make -j4`, `cargo build -j 4`, `CMAKE_BUILD_PARALLEL_LEVEL=4`). Build only the target you need. For a first build of a large project, give the user the expected time.

10. **When a job fails midway, resume rather than restart.** Read the end of the log (`tail -n 50 $D/job.log`) and the failure list, fix the cause, check the fix on the failed items alone, then rerun; the manifest skips the finished work.

11. **Finish with numbers, and never promise unseen work.** Report expected versus produced versus failed (`wc -l < out/_items.txt`, `ls out | rg -cv '^_'`, `wc -l < out/_failed.txt`), a spot check of a few outputs, and disk use afterwards. Remove temporary files you created, and the `_` manifest files once the user no longer needs to resume. If you stop early, say exactly where it stopped and the command that resumes it. Only say work is continuing when a process you started is doing it, and name its pid and log file.
