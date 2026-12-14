# tellico-bridge

Since 2026-12-10 the Tellico nodes sit on a private network behind a jump host
(`tellico.icl.utk.edu`, password only for us), and UTK's firewall drops SSH from
off campus. The Jetstream gateway VM can therefore no longer hold its own
tunnel. A machine on the UTK network holds it instead. That was the Mac mini
`M6LC9N6142` (account `bbogale`) from 2026-12-10. Since 2026-12-14, when the
Mac went offline, it is the Linux lab PC (`lab-pc`, user `yejashi`, on campus
Wi-Fi). The same script runs on both.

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
  (`TELLICO_BRIDGE_RETRY`) and sends one password per attempt. After a
  rejected password it slows down rather than stopping: 15 min, 30 min, 1 h,
  then every 2 h, until a login succeeds. `status` shows `auto-login backing
  off` meanwhile. It used to stop for good on the first rejection; on
  2026-12-11 the jump host restarted (connections refused at 12:10) and
  turned down the correct password at 12:15, which kept the service down
  until a manual login at 12:48.
- If the Keychain will not release the password (locked), the agent does not
  contact the jump host at all, and that is not counted as a rejection.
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

## On a Linux machine

- `TELLICO_BRIDGE_GATEWAY=exouser@<vm> tellico-bridge install` writes two
  systemd user units, `tellico-bridge-cluster` and `tellico-bridge-gateway`,
  and enables them (`Restart=always`, every 30 s). They also start at boot
  without a login when lingering is on (`loginctl enable-linger`); `install`
  warns when it is off. The values of `TELLICO_BRIDGE_JUMP`, `_CLUSTER`,
  `_GATEWAY` and `_NODES` at install time are written into the units. Logs:
  `journalctl --user -u tellico-bridge-cluster -u tellico-bridge-gateway`.
- The password lives in `~/.config/tellico-bridge/jump-password`, mode 600 in
  a mode-700 directory (`TELLICO_BRIDGE_PASSWORD_FILE` to move it).
  `set-password` prompts for it without echo; `forget-password` deletes it.
- The gateway unit runs under `systemd-inhibit --what=sleep:idle` when polkit
  grants that, and without it otherwise.
- Every forwarding connection runs with `ControlMaster=no` and
  `ControlPath=none`. Otherwise a user's `Host *` `ControlMaster auto` plus
  `ControlPersist` (the lab PC has both) would hand the forwards to a
  background master that systemd cannot see.

Both machines can run at once. The VM lets only one hold `127.0.0.1:18080`,
so the other's gateway side fails `ExitOnForwardFailure` and retries every
30 s. That makes it a hot standby: if the active one drops, the VM frees the
port within about 90 s and the standby takes it.

## Keys

The Mac's key is restricted at both ends: on the VM to
`restrict,port-forwarding,permitlisten="127.0.0.1:18080"` (and 18081); on the
head node to `permitopen="tellico-computeN:8000"`. It has no shell at either end.
The lab PC uses its owner's ordinary key, which already had full access to
both ends, so nothing was added there.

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
