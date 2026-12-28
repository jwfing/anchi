# Host placement: Anchi without a VM

The host placement is the daemon's default on your computer (`ANCHI_GUEST` unset or `host`): your own `claude` and `codex` sessions, with no VM. Agents run in task cells on a [remote server](REMOTE_SERVER.md), or in [task sandboxes](#agents-in-task-sandboxes) when you turn them on. Anchi's egress proxy, vault and approvals run on the computer as you, in one process the daemon starts on its own Node; Claude Code's and Codex's own sandboxes keep each session's commands away from the vault and the network, so that every request leaves through the proxy, with placeholders where a credential would be. The design and what was verified are in [the plan](architecture/HOST_PLACEMENT_PLAN.md) and [the TypeScript services plan](architecture/HOST_SERVICES_TS_PLAN.md).

```text
your terminal / IDE
  claude ──(its sandbox: httpProxyPort)──┐
  codex  ──(its proxy ⇒ HTTPS_PROXY)─────┤
                                         ▼
             Anchi host services  127.0.0.1:18180      ~/.anchi/host/
               proxy ◄── vault (encrypted files, key in memory) ◄── your key in ~/.config/anchi
               high-risk writes ──► approvals ──► desktop app, TUI, anchi approvals
                                         ▼
             GitHub, AWS, Linear, … (terminated, injected)   model API, everything else (tunnelled untouched)
```

What you get:

- the credentials you connect (GitHub, AWS, Linear, PostHog, Sentry, Firecrawl, Figma, Discord) stay in the vault; a session's commands see `anchi-placeholder` values and the proxy injects the real ones on matching requests only;
- `push main`, secret endpoints and the other high-risk operations wait for your decision, as for agents; a connector in the profile's `ask` list holds every write;
- the audit log of what sessions reached, in `~/.anchi/host/audit.jsonl`;
- no VM, no Python, no change to how you start a session.

Agents, triggers, delegation and teams need a cell on a remote server, or [task sandboxes](#agents-in-task-sandboxes); without either, a host-placement daemon refuses `tasks.create` (`HOST_PLACEMENT`). The boundary is also weaker than a remote server's cells; read [Boundary](#boundary) before relying on it.

## Requirements

- macOS or Linux with the `openssl` command line on `PATH` (macOS ships it; Debian and Ubuntu have the `openssl` package). The services sign the proxy's certificates with it; nothing else is needed beyond the Anchi daemon's own Node.
- Claude Code 2.1.285 or newer, or Codex CLI 0.166 or newer, installed as you use them. Claude Code's sandbox needs `bubblewrap` and `socat` on Linux (see its `/sandbox` panel); on macOS it uses Seatbelt.
- An Anchi checkout or release install ([Getting started](GETTING_STARTED.md)).

## Set up

The daemon is the host placement unless `ANCHI_GUEST=local` names a remote server's guest; nothing has to be set on your computer. Its vault lives under `~/.anchi/host` and is separate from a remote server's.

```bash
export ANCHI_GUEST=host
anchi daemon start                 # or: ANCHI_GUEST=host anchi daemon install, for login start
anchi setup vault init             # or vault unlock, with the key in ~/.config/anchi
anchi connectors set github        # the connectors you want sessions to use, as usual
anchi host enable                  # writes the sandbox settings and the shims, after confirmation
export PATH="$HOME/.anchi/host/bin:$PATH"   # in your shell profile, so claude and codex find the shims
anchi host status
```

The daemon starts the services process when it starts (and again if it exits), so there is nothing to install: `anchi setup install` and `anchi setup prepare --runtime codex` only unlock the vault here, and the runtime a prepare names is not built, since sessions use your own installs. In the desktop app, **Settings → Security & recovery** shows the card **This computer, no secure room** with **Check & repair** and **Enable**, which asks in a system dialog before writing.

What `anchi host enable` writes, each recorded in `~/.anchi/host/managed.json` so that `anchi host disable` restores it:

| File                                | Keys                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Refused when                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `~/.claude/settings.json`           | `sandbox.enabled`, `sandbox.allowUnsandboxedCommands: false`, `sandbox.autoAllowBashIfSandboxed`, `sandbox.network.httpProxyPort`, `sandbox.filesystem.denyRead`, and `env.SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `REQUESTS_CA_BUNDLE`, `AWS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS` for the proxy's CA                                                                                                                                                                                         | the file has a `sandbox` block Anchi did not write                                            |
| `~/.codex/config.toml`              | `default_permissions = "anchi"` at the top, and a marked block at the end: `[features.network_proxy]`, `[permissions.anchi]` (`extends = ":workspace"`, the same `deny` paths, network enabled without SOCKS, chained to the upstream proxy with `allow_local_binding` since that upstream is Anchi's proxy on loopback, and a global `"*" = "allow"` domain rule, since Codex's own proxy allows nothing until a rule exists and Anchi's proxy applies the egress list and refuses private addresses) | `default_permissions`, a `permissions.anchi` profile or `network_proxy` is already configured |
| `~/.anchi/host/bin/claude`, `codex` | Shims that set `HTTPS_PROXY`, the CA variables and the placeholder variables (`GH_TOKEN`, `AWS_ACCESS_KEY_ID`, `LINEAR_API_KEY`, …) and run the real command found later on `PATH`                                                                                                                                                                                                                                                                                                                     | —                                                                                             |

The denied paths are `~/.anchi/host/state` (the vault, the CA key and the control token), `~/.config/anchi`, `~/.ssh`, `~/.aws`, `~/.config/gh` and `~/.netrc`; the rest of `~/.anchi/host` (the trust bundle, the shims, the profile and the audit log) stays readable, since the sandboxed tools verify the proxy's certificates with the bundle. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` in the daemon's environment move the two files.

`~/.anchi/host/profile.json` holds the choices: `port` (default 18180), `ask` (connectors whose every write waits for approval) and `egress` (hosts sessions may reach, or null for any public host). Restart the daemon after changing it, or connect a connector, which registers the sessions again.

Under `~/.anchi/host`: `state/auth` (the encrypted credential files, 0600 in a 0700 directory), `state/ca` (the proxy's CA and its key, 0600), `state/run` (the control socket and its token, for the daemon only), `state/egress/settings.json`, `audit.jsonl` and `ca-bundle.pem` (the system roots plus the proxy's CA, what the sessions' tools are told to trust). The vault key is read from `~/.config/anchi/vault.key` by `scripts/vault.mjs` and sent to the services over the control socket; while unlocked it exists in that process's memory only.

## Use

Type `claude` or `codex` as before. Inside a session:

- `curl https://api.github.com/user -H "Authorization: Bearer $GH_TOKEN"` works, with the vault's token injected by the proxy; `echo $GH_TOKEN` prints `anchi-placeholder-github`;
- `git push` to a protected branch, a secrets endpoint or another high-risk operation waits for your decision in the desktop app's **Needs you**, the TUI's Approvals view or `anchi approvals`; unanswered, it is refused after the configured timeout. A chunked push (git streams pushes above 1 MiB) cannot wait: a high-risk one is rejected at once with git's own `remote rejected` report;
- `cat ~/.ssh/id_ed25519`, a raw socket or a `curl --noproxy` fail: the sandbox denies them;
- `git` over SSH fails: SSH does not pass through the proxy; use HTTPS remotes.

Only the hosts of connectors you connected are terminated and inspected (`api.github.com` and `github.com` for GitHub, `*.amazonaws.com` for AWS, and so on). Every other CONNECT, your runtime's own model API included, is a tunnel the proxy does not look into, still subject to the egress list and refused for private and link-local addresses. Claude Code's own `allowedDomains` does not apply once `httpProxyPort` is set; the profile's `egress` is what limits destinations. Codex's own domain rules stay in front of the proxy.

`anchi host status` says whether the services run and the settings are in place, and whether the shim directory comes first on `PATH`. Tools that bundle their own `claude` binary (some IDE extensions) do not pick the shim up; their commands still go through the sandbox proxy, but their model traffic and placeholders are not set.

## Agents in task sandboxes

Agents run from your computer too, each task in a sandbox made for it and removed after it. Turn it on in the desktop app under **Settings → Sandboxes**, or with the CLI:

```bash
anchi sandboxes set --cloud off                             # this computer only
anchi sandboxes set --cloud instabox --task-agents remote   # task agents in the cloud
anchi sandboxes                                             # what is set, and whether each place is ready
```

Both write `sandboxes` in `~/.anchi/settings.yaml`, which you can also edit:

```yaml
sandboxes:
  cloud: instabox # the cloud provider; leave it out for none
  taskAgents: remote # or local, the default
```

Your own agents, a conductor for example, always run on this computer. `taskAgents` is where task agents made from [roles](ROLES.md) run when nobody chooses; their conductor may choose for each, `place: local` or `remote`. Without `cloud` nothing runs, or is billed, elsewhere. One provider can be on at a time.

The older forms go on working: a backend for everything (`sandboxes: sbx` or `instabox`), or `default` with exceptions by agent or role id under `agents`. A change in the app or with the CLI replaces them.

- On this computer, `sbx`: a microVM ([Docker Sandboxes](https://docs.docker.com/sandboxes/)), with a Docker Engine of its own. Sign in with `sbx login`, run `sbx settings set ssh.agentForwardingEnabled false` and `sbx daemon restart`; Anchi starts no sandbox while SSH agent forwarding is on.
- In the cloud, `instabox`: a VM per task, billed to your instabox account, on a plan that allows turning the idle pause off. Sign in with `instabox login`. The agent runs in a container on it, without Docker.

  To let its agents fetch your private repositories at the VM's speed, store a read-only GitHub token as an instabox Secret: a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with **Contents: Read-only** and only the repositories agents need, then `instabox secrets set ANCHI_GITHUB_READ --host github.com`. instabox keeps the token and adds it outside the VM. Agents with the `github` connector can fetch every repository this token can read. Without it, private repositories are fetched through this computer.

A change holds for the sandboxes made from then on; one that exists stays where it is. Turned off by removing `sandboxes`, it takes effect when the daemon starts again. Turning it on also imports your Claude Code and Codex logins into the vault, for the agents' own model calls (`claudeAutoImport: false` and `codexAutoImport: false` turn that off). A sandbox holds placeholders only, has no network, and reaches the proxy through a relay over the stdio of one command; its rules are those of a cell. An `sbx` sandbox's traffic all goes through this computer. So does an instabox sandbox's, with two exceptions, which the proxy here allows and audits one by one (`"route":"direct"`) but does not carry:

- HTTPS to a host no connector or runtime uses (npm, PyPI, public downloads), for an agent without an `egress` list. The audit log names the host, not the paths. Under an `egress` list it goes through this computer, which can check what is asked inside the connection.
- `git clone` and `git fetch` from `github.com`. Pushes, and everything on `api.github.com`, come here.

What cannot go directly comes through this computer, only slower. A sleeping computer stops the tasks of both.

A sandbox ends ten idle minutes after the last turn, and its files go with it, `sbx` and `instabox` alike: nothing is copied to this computer. What matters has to be pushed, posted or handed in before. A task you continue later starts in an empty sandbox and a new session; it is told its first request, its last answer and your message. A turn that fails or is cancelled loses what it had not pushed.

An agent or a role whose tasks must go on where they were sets `keepFiles: true` in its file, as an agent you talk to for days does; a conductor can ask for it for one task agent (`keep_files`). Each of its tasks then has a home that is saved to `~/.anchi/host/homes` when the sandbox ends, without caches and `node_modules` and up to 1 GB, scanned for real credentials, and put back when you continue the task. From an instabox VM it crosses your line, so keep large clones out of it. A task whose home was saved once goes on being saved. The last save is the cut-off: what a process left in the background writes between it and the removal of the sandbox, seconds later, is gone. When a home cannot be saved (larger than 1 GB, longer than ten minutes, no disk space), the sandbox is kept and the task says so: Anchi tries again every ten minutes; continuing the task tries again first and does not start from the older home, and deleting the task discards the sandbox. A sandbox that cannot be removed is reported and tried again in the same way. When its task was deleted, `anchi rm` and `anchi daemon status` (`sandboxesLeft`) name it. A kept instabox VM is billed until then, and gone after its 24 hours. After a crash the next start of the daemon saves the homes to be kept and removes the sandboxes it had written down. An instabox VM deletes itself after 24 hours in any case.

For `sbx`, the Linux builds of Node.js, Claude Code and Codex are downloaded once per version (checked against pinned SHA-256 sums, kept in `~/.anchi/host/tools`), so the first task takes longer: Codex alone is 150 MB from GitHub. An instabox VM downloads its own for every task.

In the sandbox's Docker, images are pulled through the proxy: an agent with an egress list needs the registry's hosts in it. Containers reach the network only with `--network host`, and HTTPS from inside them needs the proxy's CA (`/etc/ssl/certs/ca-certificates.crt`).

Slack works in task sandboxes as it does on a server: connect a bot token with `anchi setup service slack` ([how to get one](CONNECTORS.md#slack)) and give an agent the `slack` connector. The agent gets the tools `slack_channels`, `slack_history`, `slack_replies` and `slack_post`; the services process calls Slack and returns the result, so there is not even a placeholder in the sandbox. Posts wait for your approval, with their whole text, when the agent's `approvals` or `anchi setup service-mode slack ask` says so. Your own `claude` and `codex` sessions do not get these tools.

Not available in sandboxes yet: Hermes, custom images, polling triggers, and the connectors Notion, Gmail, Drive, X and Reddit, which run as services on a remote server. An agent that needs one is refused with the reason. A local sandbox also lacks the C toolchain, Go and Rust versions of the cell image.

## Boundary

What holds, with the sandbox on and the settings written:

- A command the runtime runs cannot read the vault, the key or the denied paths, cannot open a direct connection or resolve a name, cannot reach a Unix socket, and cannot write outside the working directory and temporary directories.
- Every request such a command makes to a connected connector's host passes the proxy's egress rules, credential injection, high-risk approvals and audit; the command and the model see a placeholder, never the credential. Every other destination passes the egress list and the address check.
- The daemon never holds a credential or the vault key: the services process does, and only the daemon can reach its control socket (a 0600 socket in a 0700 directory, with a token in a 0600 file beside it).

What does not hold, stated also in [SECURITY.md](../SECURITY.md):

- The runtime process and its built-in tools run outside the sandbox: Claude Code's Read, Edit, WebFetch and WebSearch, its MCP servers, hooks and `!` commands; Codex's web search, MCP servers, apps, browser and computer use. A prompt-injected WebFetch can send what the Read tool read.
- You can turn the sandbox off, exclude commands (`sandbox.excludedCommands`, reported by `anchi host status`) or approve Codex's escalation to run unsandboxed. Anchi's settings turn Claude Code's unsandboxed retry off.
- Both sandboxes are user-space: no separate user, a shared kernel, and no protection from software you run outside them. The proxy's loopback port is reachable by every process of yours, which is the model: your processes are trusted, the sandboxed commands are not.
- TLS trust is per tool on the terminated hosts: tools that ignore the CA variables fail to verify (Apple's bundled Python among them; pass `cafile` explicitly), and Go tools under Seatbelt need Claude Code's `enableWeakerNetworkIsolation`, which widens the boundary. Tools that pin a connector host's certificate fail there.
- The computer's swap is not disabled, so the key in the services' memory can reach the disk through it.

## Remove

```bash
anchi host disable            # restores the two settings files and removes the shims
anchi daemon stop
rm -rf ~/.anchi/host          # the proxy's CA, the audit log and the vault of this placement
```

The daemon keeps running as the host placement with nothing enabled; to run agents, set up a [remote server](REMOTE_SERVER.md) or [task sandboxes](#agents-in-task-sandboxes).
