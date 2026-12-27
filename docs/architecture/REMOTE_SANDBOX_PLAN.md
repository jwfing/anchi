# Task sandboxes created on demand

**Status (2026-12-27): the egress relay, a proxy identity per sandbox and the `sbx` backend work in live runs. The daemon does not start tasks in them yet.**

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

`daemon/src/sandbox.ts` holds the lifecycle, which is the same everywhere: register, create, copy the runtime in, start the relay, start the cell runner; at the end cut access first, then remove the sandbox. A backend only creates, runs a command, removes and lists.

### Local: Docker Sandboxes (`sbx`)

Each sandbox is a microVM with its own kernel and Docker Engine, created without a host directory, shared skills or MCP servers. Live result with v0.57 on a Mac, one Claude Code turn that cloned a public repository:

- 7 s from nothing to a ready runner once the image is there (the first pull took 4 minutes), 0.3 s to remove it.
- A direct request, DNS, `sbx`'s own proxy and a host outside the egress list all failed. A `--deny-network '**'` rule on the sandbox won over an allow rule for the same sandbox.
- No process in the sandbox had the real token.
- SSH agent forwarding is on by default and set for the whole installation. The backend refuses to start until it is off, and checks the sandbox itself, since the setting counts only after `sbx daemon restart`.
- A process outlives the `sbx exec` that started it, so only `sbx rm` ends a sandbox.
- **Open:** pulling images inside the sandbox fails, because its Docker Engine uses `sbx`'s proxy, which is denied. It has to use the relay and trust the proxy's CA.

## Before the daemon can use it

- The hub starts cells through guest commands; it has to start them here on a daemon without a guest, and give agents a home that lasts between tasks, skills, the leak scan and custom images.
- Download and pin the Linux builds of Node and the runtimes on the user's computer.
- Connector services (Slack, Notion, Google) do not run in the host services.
- The remote backend. Its SSH credential must not be in a process's arguments.
- Codex, a private repository, a push and channels open for hours have not been run live.
