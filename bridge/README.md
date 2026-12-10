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
- `tellico-bridge login` is the only step that asks for a password: it opens
  one long-lived SSH master to the jump host, and the cluster agent rides on
  it. Rerun it whenever `status` says the jump host is not logged in, which
  happens after a network drop, a jump-host reboot or a Mac reboot. From
  another machine: `ssh -t bbogale@<mac> '~/.local/bin/tellico-bridge login'`.
- The cluster agent never tries the jump host without that master, so that
  it cannot run into the jump host's fail2ban.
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
