# Task sandboxes created on demand

**Status: phase A (the egress relay) verified on 2026-12-27; nothing is wired into the daemon yet.**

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

## Local backend: Docker Sandboxes (`sbx`)

From its documentation and CLI help (v0.57); **not run yet**. Each sandbox is a microVM with its own kernel and Docker Engine, so an agent can run Docker without reaching the host's.

- `sbx create --name <task> shell` without a path mounts no host directory. `--skills off` and `--static-mcp none` drop the other shared parts.
- `sbx exec -i` should give the stdio the relay needs, so both backends can use the same `relay.mjs`. To verify: binary-safe stdin and stdout, and exit when stdin closes.
- Anchi's proxy stays the only credential holder. The sandbox's own network must be denied per sandbox (a deny wins over any allow, including those a kit adds), and Anchi stores nothing with `sbx secret`. To verify: a direct request and DNS both fail while the relay works.
- SSH agent forwarding is **on by default**: a sandbox could sign with the user's keys. It is a setting for the whole installation (`ssh.agentForwardingEnabled`), so the backend must check that it is off and refuse to start otherwise.
- Sandboxes persist until `sbx rm`; the daemon must remove them at the end of a task and after a crash.

## Before the daemon can use it

- The host placement's proxy has one principal and no runtime credentials or connector services. Sandboxes need one listener and one registration each, the runtime grants, and refusal tests between sandboxes.
- The SSH credential must not be in a process's arguments.
- The runner's own channel, image build, limits and cleanup after a daemon crash.
