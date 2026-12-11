# tellico-bridge

Since 2026-12-10 the Tellico nodes sit on a private network behind a jump host
(`tellico.icl.utk.edu`, password only for us), and UTK's firewall drops SSH from
off campus. The Jetstream gateway VM can therefore no longer hold its own
tunnel. A machine on the UTK network holds it instead: today the Mac mini
`M6LC9N6142` (account `bbogale`).

```
VM 127.0.0.1:18080 --(-R, Mac's key)--> Mac 127.0.0.1:18080
    --(-L via jump-host master, Mac's key)--> tellico-compute0:8000
```

Users see no change: same public URL, same keys. The gateway on the VM still
reads `127.0.0.1:18080`.

## On the Mac

- `~/.local/bin/tellico-bridge` (this script), `~/.ssh/config` (hosts
  `tellico-gw`, `tellico`, `tellico-vm`), and two launchd agents,
  `tellico.bridge.cluster` and `tellico.bridge.gateway`, logging to
  `~/Library/Logs/`.
- `tellico-bridge login` opens one long-lived SSH master to the jump host,
  and the cluster agent rides on it. The jump host drops that session now and
  then (the first one lasted ~7.5 h, on 2026-12-10), so the Tellico password
  is kept in the Mac's login Keychain (service `tellico-bridge-jump`). When
  the master dies, the cluster agent logs in again with it through
  `SSH_ASKPASS`, which answers only a password prompt. Measured 2026-12-11:
  about 2 s.
- That automatic login is kept timid so it cannot trip the jump host's
  fail2ban. It makes at most one attempt per 5 minutes
  (`TELLICO_BRIDGE_RETRY`) and sends one password per attempt. Once the
  password is rejected it stops trying until a person succeeds. `status`
  shows `auto-login OFF` in that case.
- After a Tellico password change, run `tellico-bridge set-password` and then
  `tellico-bridge login` in Terminal on the Mac. Over SSH the login Keychain
  is locked, so `set-password` fails there unless you run
  `security unlock-keychain` first. The launchd agents run in the GUI
  session, where it is unlocked. `forget-password` removes the stored
  password; after that, every drop needs a manual `login` again. From
  another machine: `ssh -t bbogale@<mac> '~/.local/bin/tellico-bridge login'`.
- The gateway agent runs under `caffeinate -s`, so the Mac does not sleep.
  LaunchAgents need the console user to be logged in.
- `TELLICO_BRIDGE_NODES` (default `0 1`) lists the nodes to carry. Keep it
  to the nodes `service.env` runs, then rerun `install`: a forward to a node
  with no server logs a refused channel on every gateway probe.
- Update after editing: copy the script to the Mac, then run `tellico-bridge install`.

## Keys

The Mac's key is restricted at both ends: on the VM to
`restrict,port-forwarding,permitlisten="127.0.0.1:18080"` (and 18081); on the
head node to `permitopen="tellico-computeN:8000"`. It has no shell at either end.

## On the VM

- `tellico-qwen-tunnel` is disabled, and a drop-in
  (`tellico-qwen-tunnel.service.d/bridge.conf`) keeps the gateway's `Wants=`
  from starting it again. Delete the drop-in to go back to a direct tunnel.
- `/etc/ssh/sshd_config.d/50-tellico-bridge.conf` sets client keepalives, so a
  dead bridge frees its port within about 90 s.
- The gateway's Slurm walltime draining (`TELLICO_GATEWAY_SLURM_SSH`) needs
  SSH from the VM to tellico, so it is off in practice until ICL lets the VM
  through. Requests still flow; only job-handover draining is lost.

## Going back

Ask ICL to allow `149.165.168.226` through to the jump host and to give the
account key login there. Then delete the VM drop-in, run `tellico-qwen-tunnel
start` there, and run `tellico-bridge uninstall` on the Mac.
