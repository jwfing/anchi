# Anchi on a Linux server

On your computer the Anchi daemon runs as the [host placement](HOST_PLACEMENT.md), and tasks run in [task sandboxes](HOST_PLACEMENT.md#agents-in-task-sandboxes), here or in the cloud. That is the setup for most people. Anchi can also run on a Linux server as a whole: the daemon, the trusted services and the task cells on one machine, which you use after logging in to it.

Choose it for what task sandboxes cannot do yet: Hermes, custom images, polling triggers, and the connectors Notion, Gmail, Drive, X and Reddit. It also keeps working while your computer sleeps.

There is no connection between machines. The desktop app, the TUI and the CLI use the daemon of the computer they run on, and agents hand work to agents of the same daemon only. Up to 0.5 a client could use a remote daemon over SSH (`anchi server`, `scripts/remote.sh`) and daemons could be linked (`anchi team`, `execution:` in an agent file); see [Coming from 0.5](#coming-from-05).

## Set up

The server needs Debian or Ubuntu on x86_64 with systemd, Python 3.11+ and passwordless sudo for its login user, who is trusted with everything Anchi holds there. Log in to it, then:

```bash
curl -fsSL https://anchi.elseward.xyz/install.sh | sh
sudo loginctl enable-linger "$USER"        # the daemon runs without a login session
ANCHI_GUEST=local anchi daemon install     # this machine is its own guest, from now on
anchi setup install                        # trusted services, cells and the base image
anchi setup vault init
```

Then connect a runtime and accounts as in [Getting started](GETTING_STARTED.md), with `anchi` (the TUI) or the CLI on the server. Sign-ins that open a browser print their address instead; Claude's and ChatGPT's work from any browser (`anchi setup claude --sign-in`, `anchi setup codex --sign-in`). Google, X and Reddit send the browser back to `127.0.0.1` on the server, so forward the callback port the printed address names, for example `ssh -L <port>:127.0.0.1:<port> <server>`.

To update, wait for tasks to finish, then run `anchi update`, `systemctl --user restart anchi-daemon.service` and `anchi setup install`.

### Where Anchi keeps its data

Agents' homes (their checkouts, caches and build output) and the image layers live under `/var/lib/anchi`, and grow with use. To keep them on another disk, stop the daemon and move them once:

```bash
systemctl --user stop anchi-daemon.service
sudo python3 ~/.local/share/anchi/current/guest/anchi_data_dir.py /data/anchi --home "$HOME"
systemctl --user start anchi-daemon.service
```

The script:

- it refuses a path that is relative, contains `.` or `..`, lies inside `/var/lib/anchi` or the login user's home, or is on a filesystem other than ext4, xfs or btrfs (the image layers are overlays);
- it creates the directory (root, mode 0700), copies the existing data there with its owners, checks the copy, and bind-mounts it at `/var/lib/anchi` with the systemd unit `var-lib-anchi.mount`, so the cell manager and the checks keep their paths;
- it adds a drop-in that keeps the egress proxy out of the new path, as its unit keeps it out of `/var/lib/anchi`;
- only then it removes the old copy. If the mount fails, the data stays where it was.

Running it again with the same directory changes nothing. Moving the data a second time, to another directory, is refused. The copy needs room for all of the data plus 512 MB. A cell refuses to start with `DISK_FULL` when the disk holding `/var/lib/anchi` has under 512 MB free.

### On an instabox machine

instabox pauses a machine once it has been idle for 30 minutes, and a daemon waiting for its next schedule counts as idle. On a paid plan, turn that off: `instabox auto-suspend <machine> 0` and `instabox max-run <machine> -1`. `/data` is the disk you can resize, so keep Anchi's data in `/data/anchi`.

## Limits

- **Vault key.** The master key is in `~/.config/anchi/vault.key` on the server (0600, in a 0700 directory). Neither cells nor the trusted services can read it. The server's administrator, anyone who can SSH in as its login user, and for instabox the platform itself can. A snapshot or fork of the machine copies the key together with the encrypted vault.
- **Restarts.** The unlocked master key lives in tmpfs, so a restart of the server (a reboot, a disk resize, an instabox stop and start, not a pause) locks the vault. Because the key is on the same machine, locking it there protects nothing, and the daemon unlocks it again when it starts, so triggers keep working after a restart. Its log says `unlocked the vault with the vault key on this server`.
- **DNS.** The egress proxy may query the resolvers `/etc/resolv.conf` names on port 53. An instabox machine names public resolvers; a machine with systemd-resolved names its stub, `127.0.0.53`. The allowed resolvers are reread every two minutes, so when a VPN client rewrites `/etc/resolv.conf` (Tailscale names `100.100.100.100`), lookups through the proxy fail for up to two minutes and then use the new resolver.
- Delete or recreate the machine to reset it.
- The setup above has not been run on a new server in this form; the guest itself is installed and checked on Debian 13 and in CI on Ubuntu.

## Live checks

From a source checkout on the server:

```bash
ANCHI_GUEST=local make verify-guest verify-anchi
```

## Coming from 0.5

- `anchi server`, `anchi team`, `ANCHI_SERVER` and `scripts/remote.sh` are gone. `--server` accepts `local` only. The files `~/.anchi/server`, `~/.anchi/servers.json` and `~/.anchi/peers` are no longer read; you may delete them.
- An agent file with `execution:`, or with a delegate on another machine (`<node>/<agent>/<generation>`), no longer loads and says so. Delete the file, or give it a runtime of its own.
- Tasks that ran elsewhere stay in the history; what was kept about them for the other machine is deleted when the new daemon first starts.
- A server set up with `scripts/remote.sh` keeps running its daemon and its triggers until you stop it there: `systemctl --user disable --now anchi-daemon.service`. `/usr/local/bin/anchi-bridge` on it is unused.
