# `anchi` command reference

Generated from `anchi --help` by `scripts/gen-skill-cli.py`; run `anchi <command> --help` for the installed version. From a source checkout, use `scripts/anchi`.

## `anchi`

```text
Usage: anchi [options] [command]

Anchi (安栖): a secured agent team

Options:
  -V, --version                    output the version number
  --server <target>                the server to use: local, a name from anchi
                                   server ls, instabox:<machine> or
                                   ssh:<[user@]host> (default: ANCHI_SERVER,
                                   else the saved one, else local)

Commands:
  server [server]                  List the saved servers, * before the one in
                                   use, or use one: local, a saved name,
                                   instabox:<machine> or ssh:<[user@]host>
  update [options]                 Update this installation to the latest
                                   release
  tui                              Open the full-screen client (starts the
                                   daemon if needed)
  keys                             Key bindings of the TUI: the defaults merged
                                   with ~/.anchi/keybindings.json
  run [options] <agent> <text...>  Give an agent a task and stream it until the
                                   turn ends
  send [options] <task> <text...>  Send a follow-up to a task
  retry [options] <task>           Run a failed or cancelled task again:
                                   continue its session, or start over
  audit [options] <task>           A task's external access: hosts requested,
                                   credentials injected, refusals (egress audit
                                   log)
  access [options]                 External access of every agent over a period:
                                   hosts, injections, refusals
  usage [options]                  Token use by agent, model, runtime or day,
                                   and the subscription limits last seen
  tasks [options]                  List tasks, newest first
  rm <task>                        Delete a finished task, the tasks it
                                   delegated and their transcripts
  scan <task>                      Credential-invariant scan of a task's live
                                   cell
  roles                            Roles conductors make task agents from:
                                   shipped ones and those in ~/.anchi/roles
  sandboxes                        Where tasks run: Docker Sandboxes on this
                                   computer, and a cloud provider if chosen
  workflow                         Workflows of agents, from ~/.anchi/workflows,
                                   and their runs
  skills                           Skills agents can use
  triggers                         Agents' schedules and polls, with their next
                                   run and last result
  approvals [options]              Writes waiting for your approval
  approve <id>                     Approve a write waiting for approval
  deny <id>                        Deny a write waiting for approval
  cancel <task>                    Cancel a running or queued task; its work and
                                   transcript are kept
  agents [options]                 List or manage agents
  team                             Manage peer teams and legacy remote execution
                                   members
  setup                            Runtime and connector setup
  host                             The host placement: Anchi without a VM, for
                                   your own claude and codex sessions
                                   (ANCHI_GUEST=host)
  daemon                           Manage the background daemon
```

### `anchi server`

```text
Usage: anchi server [options] [command] [server]

List the saved servers, * before the one in use, or use one: local, a saved
name, instabox:<machine> or ssh:<[user@]host>

Commands:
  ls                   List the saved servers, * before the one in use
  add <name> <target>  Save a remote server under a short name:
                       instabox:<machine> or ssh:<[user@]host>, any Debian or
                       Ubuntu host SSH reaches with a key
  rm <name>            Forget a saved server; local is used from then on if it
                       was in use
```

#### `anchi server ls`

```text
Usage: anchi server ls [options]

List the saved servers, * before the one in use
```

#### `anchi server add`

```text
Usage: anchi server add [options] <name> <target>

Save a remote server under a short name: instabox:<machine> or
ssh:<[user@]host>, any Debian or Ubuntu host SSH reaches with a key
```

#### `anchi server rm`

```text
Usage: anchi server rm [options] <name>

Forget a saved server; local is used from then on if it was in use
```

### `anchi update`

```text
Usage: anchi update [options]

Update this installation to the latest release

Options:
  --check     Check for a newer version without installing
```

### `anchi tui`

```text
Usage: anchi tui [options]

Open the full-screen client (starts the daemon if needed)
```

### `anchi keys`

```text
Usage: anchi keys [options] [command]

Key bindings of the TUI: the defaults merged with
~/.anchi/keybindings.json

Commands:
  init        Write a starting keybindings.json (the leader and an example)
```

#### `anchi keys init`

```text
Usage: anchi keys init [options]

Write a starting keybindings.json (the leader and an example)
```

### `anchi run`

```text
Usage: anchi run [options] <agent> <text...>

Give an agent a task and stream it until the turn ends

Options:
  -v, --verbose  show tool output
```

### `anchi send`

```text
Usage: anchi send [options] <task> <text...>

Send a follow-up to a task

Options:
  -v, --verbose  show tool output
```

### `anchi retry`

```text
Usage: anchi retry [options] <task>

Run a failed or cancelled task again: continue its session, or start over

Options:
  --fresh        start over: a new task with the same request
  -v, --verbose  show tool output
```

### `anchi audit`

```text
Usage: anchi audit [options] <task>

A task's external access: hosts requested, credentials injected, refusals
(egress audit log)

Options:
  --json      the full report as JSON
```

### `anchi access`

```text
Usage: anchi access [options]

External access of every agent over a period: hosts, injections, refusals

Options:
  --since <age>  period, e.g. 24h or 7d (default: "7d")
  --json         the summary as JSON
```

### `anchi usage`

```text
Usage: anchi usage [options]

Token use by agent, model, runtime or day, and the subscription limits last seen

Options:
  --since <age>  period, e.g. 24h or 7d (default: "7d")
  --by <group>   agent, model, runtime or day (default: "agent")
  --json         totals and limits as JSON
```

### `anchi tasks`

```text
Usage: anchi tasks [options]

List tasks, newest first

Options:
  -a, --agent <id>
  -s, --status <status>  queued, running, done, failed or cancelled
  -q, --search <words>   words in the title or result
  --since <age>          created within, e.g. 24h or 7d
  -n, --limit <n>        how many (default: "50")
  --json                 Print the task array as JSON
```

### `anchi rm`

```text
Usage: anchi rm [options] <task>

Delete a finished task, the tasks it delegated and their transcripts
```

### `anchi scan`

```text
Usage: anchi scan [options] <task>

Credential-invariant scan of a task's live cell
```

### `anchi roles`

```text
Usage: anchi roles [options]

Roles conductors make task agents from: shipped ones and those in ~/.anchi/roles
```

### `anchi sandboxes`

```text
Usage: anchi sandboxes [options] [command]

Where tasks run: Docker Sandboxes on this computer, and a cloud provider if
chosen

Commands:
  set [options]  Choose the cloud provider and where task agents run by default
```

#### `anchi sandboxes set`

```text
Usage: anchi sandboxes set [options]

Choose the cloud provider and where task agents run by default

Options:
  --cloud <provider>     instabox (billed to your account there) or off
  --task-agents <place>  local or remote
```

### `anchi workflow`

```text
Usage: anchi workflow [options] [command]

Workflows of agents, from ~/.anchi/workflows, and their runs

Commands:
  start [options] <workflow>  Start a run; it goes on in the daemon
  runs [options]              List runs, newest first
  show [options] <run>        A run's steps, their tasks and its values
  cancel <run>                End a run and cancel the task it waits for
  resume [options] <run>      Run the last step of a stopped run again, or
                              another of its steps
```

#### `anchi workflow start`

```text
Usage: anchi workflow start [options] <workflow>

Start a run; it goes on in the daemon

Options:
  -i, --input <name=value>  an input of the workflow; repeat for more (default:
                            [])
```

#### `anchi workflow runs`

```text
Usage: anchi workflow runs [options]

List runs, newest first

Options:
  --json      Print the run array as JSON
```

#### `anchi workflow show`

```text
Usage: anchi workflow show [options] <run>

A run's steps, their tasks and its values

Options:
  --json      Print the run as JSON
```

#### `anchi workflow cancel`

```text
Usage: anchi workflow cancel [options] <run>

End a run and cancel the task it waits for
```

#### `anchi workflow resume`

```text
Usage: anchi workflow resume [options] <run>

Run the last step of a stopped run again, or another of its steps

Options:
  --at <state>   the step to run instead
  --note <text>  added to the request of the step's agent
```

### `anchi skills`

```text
Usage: anchi skills [options] [command]

Skills agents can use

Commands:
  add [options] <source>  From a local directory with SKILL.md, or a GitHub URL
                          (pinned to its commit); a directory or repository of
                          skills adds each one
  update [options] [id]   Update GitHub skills to the latest commit of their
                          URL, after showing what changes
  rm <id>                 Remove a skill; agents that list it fail to start
                          until it is removed from them
```

#### `anchi skills add`

```text
Usage: anchi skills add [options] <source>

From a local directory with SKILL.md, or a GitHub URL (pinned to its commit); a
directory or repository of skills adds each one

Options:
  --id <id>   the id of a single skill
```

#### `anchi skills update`

```text
Usage: anchi skills update [options] [id]

Update GitHub skills to the latest commit of their URL, after showing what
changes

Options:
  -y, --yes   update without asking
```

#### `anchi skills rm`

```text
Usage: anchi skills rm [options] <id>

Remove a skill; agents that list it fail to start until it is removed from them
```

### `anchi triggers`

```text
Usage: anchi triggers [options]

Agents' schedules and polls, with their next run and last result
```

### `anchi approvals`

```text
Usage: anchi approvals [options]

Writes waiting for your approval

Options:
  --json      Print the pending approval array as JSON
```

### `anchi approve`

```text
Usage: anchi approve [options] <id>

Approve a write waiting for approval
```

### `anchi deny`

```text
Usage: anchi deny [options] <id>

Deny a write waiting for approval
```

### `anchi cancel`

```text
Usage: anchi cancel [options] <task>

Cancel a running or queued task; its work and transcript are kept
```

### `anchi agents`

```text
Usage: anchi agents [options] [command]

List or manage agents

Options:
  --json                    Print the agent array as JSON

Commands:
  delegates [options] <id>  List or edit which agents this agent may delegate
                            work to
  create [options] <id>     Review and create a starter agent without a model
                            call
  rm [options] <id>         Delete an agent with its tasks and its files in the
                            guest
  allow-host <id> <host>    Add one host to an agent's egress list (a host its
                            cells were refused)
```

#### `anchi agents delegates`

```text
Usage: anchi agents delegates [options] <id>

List or edit which agents this agent may delegate work to

Options:
  --allow <agent>   Add one agent to the delegation allowlist
  --revoke <agent>  Remove one agent from the delegation allowlist
  --clear           Revoke all delegation, including inherited grants
  --preview         Review the change without saving
  -y, --yes         Save the reviewed change without an interactive prompt
```

#### `anchi agents create`

```text
Usage: anchi agents create [options] <id>

Review and create a starter agent without a model call

Options:
  --runtime <runtime>  codex, claude-code or hermes
  --preview            Print the proposal without saving it
  -y, --yes            Save the reviewed starter without an interactive prompt
```

#### `anchi agents rm`

```text
Usage: anchi agents rm [options] <id>

Delete an agent with its tasks and its files in the guest

Options:
  -y, --yes   delete without typing the id
```

#### `anchi agents allow-host`

```text
Usage: anchi agents allow-host [options] <id> <host>

Add one host to an agent's egress list (a host its cells were refused)
```

### `anchi team`

```text
Usage: anchi team [options] [command]

Manage peer teams and legacy remote execution members

Commands:
  network [options]        Configure this daemon’s mutually authenticated peer
                           listener
  peers [options]          Show the synchronized team directory
  join [options] <server>  Pair with a configured machine through its owner
                           connection; discover its team
  revoke [options] <node>  Revoke a machine identity throughout the reachable
                           team
  nodes                    List execution nodes saved on the team coordinator
  add [options] <id>       Add a team member using an existing agent on an
                           execution node
```

#### `anchi team network`

```text
Usage: anchi team network [options]

Configure this daemon’s mutually authenticated peer listener

Options:
  --label <label>  Machine name in the team directory
  --address <url>  tls://host:port reachable from all team machines
  --listen <host>  Local bind address (default: "0.0.0.0")
  --port <port>    Local listening port (default: "9847")
```

#### `anchi team peers`

```text
Usage: anchi team peers [options]

Show the synchronized team directory

Options:
  --json      Print nodes and global agent ids as JSON
```

#### `anchi team join`

```text
Usage: anchi team join [options] <server>

Pair with a configured machine through its owner connection; discover its team

Options:
  -y, --yes   Trust the machine and its team without prompting
```

#### `anchi team revoke`

```text
Usage: anchi team revoke [options] <node>

Revoke a machine identity throughout the reachable team

Options:
  -y, --yes   Revoke without prompting
```

#### `anchi team nodes`

```text
Usage: anchi team nodes [options]

List execution nodes saved on the team coordinator
```

#### `anchi team add`

```text
Usage: anchi team add [options] <id>

Add a team member using an existing agent on an execution node

Options:
  --node <name>  Saved server alias on the coordinator
  --agent <id>   Existing agent id on that node
  --preview      Review the member configuration without saving
  -y, --yes      Save without an interactive prompt
```

### `anchi setup`

```text
Usage: anchi setup [options] [command]

Runtime and connector setup

Commands:
  prepare [options]                               Prepare the environment, credential storage and one runtime; resume completed steps
  status [options]                                Guest, vault, runtimes, connectors and services at a glance
  codex [options]                                 Import the Codex login from ~/.codex/auth.json into the vault, or sign in to ChatGPT without the Codex CLI (--sign-in)
  claude [options]                                Store a `claude setup-token` token or an Anthropic API key in the vault, or sign in to Claude in a browser (--sign-in)
  hermes [options]                                Store Hermes's OpenAI-compatible endpoint, API key and default model in the vault
  start                                           Start the guest's services (host placement: the proxy and the vault)
  install [options]                               Install or update the services on a remote server and build the base image
  vault <action>                                  init or unlock the vault with the key in ~/.config/anchi/vault.key
  connector [options] <id>                        Connect github, aws, linear, posthog, sentry, firecrawl, figma or discord (secrets are read without echo)
  disconnect [options] <id>                       Remove a connector or service credential from the vault (Google accounts are revoked too)
  service [options] <id>                          Connect gmail, drive, x or reddit (browser sign-in), or notion or slack (token, without echo)
  reddit-client <client-id> <developer-username>  Store an approved Reddit installed app client; callback http://127.0.0.1:48174/callback
  x-client <client-id>                            Store an X native app Client ID; register http://127.0.0.1:48173/callback in X
  google-client [options] [path]                  Store your own Google Cloud Desktop app OAuth client JSON (Gmail and Drive); it overrides the built-in client
  service-mode <id> <mode>                        Writes of a service: auto, or ask (X and Reddit ask until set to auto)
```

#### `anchi setup prepare`

```text
Usage: anchi setup prepare [options]

Prepare the environment, credential storage and one runtime; resume completed
steps

Options:
  --runtime <runtime>  codex, claude-code or hermes (default: detected login)
  -y, --yes            do not ask for confirmation
```

#### `anchi setup status`

```text
Usage: anchi setup status [options]

Guest, vault, runtimes, connectors and services at a glance

Options:
  --json      the full status as JSON
```

#### `anchi setup codex`

```text
Usage: anchi setup codex [options]

Import the Codex login from ~/.codex/auth.json into the vault, or sign in to
ChatGPT without the Codex CLI (--sign-in)

Options:
  -y, --yes   do not ask for confirmation
  --sign-in   sign in in any browser with a one-time code; Anchi keeps the login
              refreshed
```

#### `anchi setup claude`

```text
Usage: anchi setup claude [options]

Store a `claude setup-token` token or an Anthropic API key in the vault, or sign
in to Claude in a browser (--sign-in)

Options:
  --sign-in   sign in in a browser; Anchi creates and stores a one-year token
```

#### `anchi setup hermes`

```text
Usage: anchi setup hermes [options]

Store Hermes's OpenAI-compatible endpoint, API key and default model in the
vault

Options:
  --base-url <url>  e.g. https://openrouter.ai/api/v1
  --model <model>   the default model, e.g. nousresearch/hermes-4-405b
```

#### `anchi setup start`

```text
Usage: anchi setup start [options]

Start the guest's services (host placement: the proxy and the vault)
```

#### `anchi setup install`

```text
Usage: anchi setup install [options]

Install or update the services on a remote server and build the base image

Options:
  -y, --yes   do not ask for confirmation
```

#### `anchi setup vault`

```text
Usage: anchi setup vault [options] <action>

init or unlock the vault with the key in ~/.config/anchi/vault.key
```

#### `anchi setup connector`

```text
Usage: anchi setup connector [options] <id>

Connect github, aws, linear, posthog, sentry, firecrawl, figma or discord
(secrets are read without echo)

Options:
  --from-gh         github: import the token the gh CLI is logged in with
  --profile <name>  aws: use a host profile (SSO); the daemon keeps it refreshed
  -y, --yes         do not ask for confirmation
```

#### `anchi setup disconnect`

```text
Usage: anchi setup disconnect [options] <id>

Remove a connector or service credential from the vault (Google accounts are
revoked too)

Options:
  --account <name>  gmail or drive: the account to disconnect (default: default)
```

#### `anchi setup service`

```text
Usage: anchi setup service [options] <id>

Connect gmail, drive, x or reddit (browser sign-in), or notion or slack (token,
without echo)

Options:
  --account <name>  gmail or drive: name this Google account (e.g. work) to
                    connect more than one; agents pick it with accounts: {
                    gmail: work }
```

#### `anchi setup reddit-client`

```text
Usage: anchi setup reddit-client [options] <client-id> <developer-username>

Store an approved Reddit installed app client; callback
http://127.0.0.1:48174/callback
```

#### `anchi setup x-client`

```text
Usage: anchi setup x-client [options] <client-id>

Store an X native app Client ID; register http://127.0.0.1:48173/callback in X
```

#### `anchi setup google-client`

```text
Usage: anchi setup google-client [options] [path]

Store your own Google Cloud Desktop app OAuth client JSON (Gmail and Drive); it
overrides the built-in client

Options:
  --remove    remove your client and use the built-in one, when Anchi ships one
```

#### `anchi setup service-mode`

```text
Usage: anchi setup service-mode [options] <id> <mode>

Writes of a service: auto, or ask (X and Reddit ask until set to auto)
```

### `anchi host`

```text
Usage: anchi host [options] [command]

The host placement: Anchi without a VM, for your own claude and codex sessions
(ANCHI_GUEST=host)

Commands:
  status [options]  Whether the host placement is installed, running and written
                    into the runtimes
  enable [options]  Write Claude Code's and Codex's sandbox and trust settings
                    and the shims (undo: anchi host disable)
  disable           Restore the runtime settings Anchi changed and remove the
                    shims
```

#### `anchi host status`

```text
Usage: anchi host status [options]

Whether the host placement is installed, running and written into the runtimes

Options:
  --json      the full status as JSON
```

#### `anchi host enable`

```text
Usage: anchi host enable [options]

Write Claude Code's and Codex's sandbox and trust settings and the shims (undo:
anchi host disable)

Options:
  -y, --yes   skip the confirmation
```

#### `anchi host disable`

```text
Usage: anchi host disable [options]

Restore the runtime settings Anchi changed and remove the shims
```

### `anchi daemon`

```text
Usage: anchi daemon [options] [command]

Manage the background daemon

Commands:
  start           Start the daemon in the background if it is not running
  stop            Stop the daemon; its cells are scanned and closed, running
                  turns end
  status          Whether the daemon runs, with its pid, home, start time,
                  clients and cells, as JSON
  install         Run the daemon at login (launchd on macOS, a systemd user unit
                  on Linux)
  uninstall       Stop running the daemon at login
```

#### `anchi daemon start`

```text
Usage: anchi daemon start [options]

Start the daemon in the background if it is not running
```

#### `anchi daemon stop`

```text
Usage: anchi daemon stop [options]

Stop the daemon; its cells are scanned and closed, running turns end
```

#### `anchi daemon status`

```text
Usage: anchi daemon status [options]

Whether the daemon runs, with its pid, home, start time, clients and cells, as
JSON
```

#### `anchi daemon install`

```text
Usage: anchi daemon install [options]

Run the daemon at login (launchd on macOS, a systemd user unit on Linux)
```

#### `anchi daemon uninstall`

```text
Usage: anchi daemon uninstall [options]

Stop running the daemon at login
```
