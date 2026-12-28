# Task sandboxes created on demand

**Status (2026-12-27): the daemon runs tasks in `sbx` and instabox sandboxes, tried live; how to use them is in [Host placement](../HOST_PLACEMENT.md#agents-in-task-sandboxes).**

Goal: the daemon creates a sandbox per task, in Docker on its own machine or on a temporary remote machine, and removes it afterwards. The credential boundary stays the one task cells have: placeholders inside, one way out, credentials added by the proxy outside.

## Egress relay

A remote sandbox has no route to the proxy, and the remote machine may refuse port forwarding. The relay needs only the stdio of one command:

```text
container (--network none)
  127.0.0.1:3128 → /run/anchi/proxy.sock
        │ relay.mjs, beside the container (cell-runner/src/relay.ts)
        │ HTTP/2 over the stdio of one SSH command, one stream per connection
        ▼
daemon (daemon/src/egress-relay.ts) → the proxy listener of this sandbox only
```

The sandbox end is untrusted. It can open connections to that one listener, at most 128 at once; any other stream is refused, and a protocol error ends the channel. When the channel ends, every connection closes and the socket is removed. The proxy identifies the sandbox by the listener, never by what the sandbox says.

### Traffic that skips the daemon's computer

On instabox the relay runs on the VM, outside the container, so it can use the VM's network where no credential is due (cell-runner/src/direct.ts). It asks the proxy first, over the relay, with an `anchi-direct` header on the request the proxy would otherwise carry:

- `CONNECT host:443`: 204 when the sandbox has no egress list and no rule names the host. The relay resolves the host, refuses an address that is not public, and passes bytes.
- A git fetch from `github.com`: git's TLS ends in the relay, with a certificate made on the VM that only this container trusts. 204 when the proxy would forward the fetch, with `anchi-credential: yes` when it would add the GitHub credential. Only then does the relay add instabox's placeholder for the read-only token.

Any other answer, a failure or a GitHub answer other than 200 sends the same request through the proxy. The question gives an agent that asks it itself nothing: the answer is a 204, and an audit row.

## Live result

Host placement proxy code on a Mac, an unprivileged `node:22` container without network on a temporary cloud machine:

- Only `lo` exists in the container; a direct request fails, and a host outside the egress list gets 403.
- `git clone` of a public repository, 8 parallel git requests and a Claude Code turn that ran a tool all worked. The container held a placeholder; the proxy injected the token on 4 of 4 model requests.
- After the daemon closed the channel the socket was gone and requests failed.
- Every byte crosses the daemon's own line twice. An 11 MB clone took 37 s through the relay, 20 s directly on the Mac and 2 s directly on the cloud machine. Raw SSH to that machine reached about 0.6 MB/s and the relay about 0.4 MB/s, so the line is the main limit. A daemon near the sandboxes (a remote server) avoids it.

Not covered: Codex, a private repository, a push, and channels open for hours.

## A proxy identity per sandbox

`sandbox.register` on the services' control socket opens a Unix socket for one task and returns its path. Connections there act as that task, with its connectors, approvals, egress list and its own runtime's login, whatever the client sends. Unlike the user's own sessions, all of a sandbox's traffic is terminated and decided; only HTTPS on port 443 and plain HTTP without credentials leave. `sandbox.unregister` cuts open connections, refuses held writes and removes the socket. The runtime logins (`runtimes.*`) are stored in the vault like the guest's.

## Backends

`daemon/src/sandbox.ts` holds the lifecycle, which is the same everywhere: register, create, install the pinned tools, restore the task's home, start the relay, start the cell runner; at the end cut access first, then save the home and remove the sandbox, which is kept when the save fails. A backend only creates, runs a command and removes. `sandbox-cells.ts` answers the hub's cell commands with it, and writes each sandbox down before creating it, so a restart after a crash removes exactly its own.

Homes are per task, not per agent as on a server: an agent can have several sandboxes at once, on different machines, and an idle one would overwrite the others' work.

### Local: Docker Sandboxes (`sbx`)

Each sandbox is a microVM with its own kernel and Docker Engine, created without a host directory, shared skills or MCP servers. Live result with v0.57 on a Mac, one Claude Code turn that cloned a public repository:

- 7 s from nothing to a ready runner once the image is there (the first pull took 4 minutes), 0.3 s to remove it.
- A direct request, DNS, `sbx`'s own proxy and a host outside the egress list all failed. A `--deny-network '**'` rule on the sandbox won over an allow rule for the same sandbox.
- No process in the sandbox had the real token.
- SSH agent forwarding is on by default and set for the whole installation. The backend refuses to start until it is off, and checks the sandbox itself, since the setting counts only after `sbx daemon restart`.
- A process outlives the `sbx exec` that started it, so only `sbx rm` ends a sandbox.
- Its Docker Engine is started again with the relay as its proxy; pulling and running a public image worked.

### Remote: instabox

A VM per task with a container inside, `--network none`, no capabilities, no new privileges. The VM downloads the tools and builds the image itself, so only the relay's traffic crosses the user's connection. SSH reads its token from a 0600 configuration file.

Live result with a Codex agent through the daemon: 76 s and about 110 s from nothing to a ready runner, most of it the VM building its image; a clone, a file and a reply; no direct network. The daemon was then killed: on its next start it saved the home (5 MB), removed the VM and continued the same task in a new one, with its files and its session. The same check passed with a Claude agent in `sbx`.

### Local Codex

A Codex agent in `sbx` did the same work, and continued it after a crash from a sandbox that had stopped meanwhile. Starts took 15 s, but twice over four minutes: each `sbx` command then waited 21 s before it reached its own daemon. That came and went, and the cause is not known.

### Direct traffic

Live result (2026-12-27) on an instabox VM: a full clone of a private repository of about 180 MB took 20 s, where the line through the Mac carried 0.27 MB/s; a public one took 3 s and an npm install of 17 packages 5 s. A push still came through the Mac, link-local and Docker addresses were refused, and the container saw neither the placeholder nor a way to change the relay's directory.

## What is missing

- The home of an instabox task with `keepFiles: true` is saved to, scanned on and restored from the daemon's computer. With a large clone in it that takes longer than the ten minutes allowed on a slow line, and the task cannot be continued.
- Cancelling a task while its sandbox is set up takes effect after the step under way; for instabox, creating the VM and building its image is one step of about a minute.
- The connector services (Slack, Notion, Google) do not run in the host services, custom images are refused, and so are polling triggers.
- The remote sandbox builds its image every time.
- Restarting the host services ends the access of running sandboxes; their tasks fail and can be continued.
- A private repository, a push and channels open for hours have not been run live.
