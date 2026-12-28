# Roles and conductors

A **role** says what a kind of worker does and may reach: `dev`, `reviewer`, `sysop`. It never runs by itself. A **conductor** is an agent of yours that makes temporary **task agents** from roles, one for each part of the work. You talk to the conductor and tell it in plain language how the team works.

```yaml
# ~/.anchi/agents/lead.yaml
runtime: claude-code
connectors: [slack]
approvals: { slack: ask }
roles: [dev, reviewer, sysop]
prompt:
  text: |
    You lead a team and do none of the work yourself. For a ticket, have a sysop find the cause. If it
    is clear, show me a draft of the issue and wait for my yes. Then a dev fixes it and a reviewer
    reviews, until the reviewer approves the newest commit. Tell me when it is ready to merge.
```

You can write the file yourself, tick roles on **New agent → Blank agent** or in an agent's **Access** tab in the desktop app, or describe the conductor to the builder.

Start it like any agent: open it in the desktop app and write to it, or `anchi run lead "…"`. It needs [task sandboxes](HOST_PLACEMENT.md#agents-in-task-sandboxes) for roles with `read` or `comment` access; a remote server refuses to start those.

## Roles

`anchi roles` lists them, and so does **Settings → Roles** in the [desktop app](DESKTOP.md), where you can change a role's description, AI accounts, models, access and instructions. **New role** there makes one of your own, empty or as a copy of another; give it to an agent under the agent's **Access**. `dev`, `reviewer` and `sysop` are shipped. A file in `~/.anchi/roles/<id>.yaml` adds a role, or changes a shipped one: each field it sets replaces the shipped field as a whole.

```yaml
# ~/.anchi/roles/reviewer.yaml — the shipped prompt and access, with your rules
runtimes: [codex, claude-code]
differentRuntimeFrom: dev
rules:
  - { repos: ["my-company/*"], file: rules/company-review.md }
  - {
      repos: ["me/app", "me/site"],
      text: "Keep it short; style does not matter.",
    }
```

| Field                                   | Meaning                                                                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `description`                           | one line for the conductor, which chooses by it                                                                                           |
| `runtimes`                              | those it may run on; the first is the default, the conductor may pick another                                                             |
| `models`                                | a model per runtime, such as `{ codex: gpt-5.5 }`                                                                                         |
| `differentRuntimeFrom`                  | another role: it must run on a runtime that role did not use for the same pull request, so Codex reviews what Claude wrote and vice versa |
| `access`                                | the most it may do, by connector, in the [levels of workflows](WORKFLOWS.md#access-levels)                                                |
| `prompt`                                | `text`, or a `file` relative to the role's file                                                                                           |
| `rules`                                 | added to the prompt when the repository matches `owner/repo` or `owner/*`; the repository's own `AGENTS.md` still applies                 |
| `keepFiles`                             | `true` saves a task agent's files and conversation when its [sandbox](HOST_PLACEMENT.md) ends; by default they are deleted               |
| `skills`, `image`, `egress`, `maxTasks` | as in an [agent file](AGENT_TEAM.md)                                                                                                      |

An agent and a role cannot share an id: the agent hides the role, and `anchi roles` says so. A workflow's step may name a role as its `agent`; its `access` must fit the role.

## What the conductor can and cannot do

It gets the tools `anchi_list_roles`, `anchi_spawn`, `anchi_send_to_task`, `anchi_task_status` and `anchi_list_tasks`. `anchi_spawn` takes a role, the task, and optionally the repository, the pull request, a runtime, narrower access, whether to keep its files, where it runs, and fields the task agent must hand in. An agent that conducts long jobs should have `keepFiles: true` itself: otherwise its conversation goes ten idle minutes after its last turn.

- It gives a role's access or less. Anything more is refused by the daemon, and the proxy enforces the levels outside the sandbox. When you narrow a role's file, task agents that exist are held to it from their next turn.
- `comment` holds for the one pull request it named.
- Where a task agent runs is no part of its role: `place` is `local` or `remote`, by default what [`sandboxes`](HOST_PLACEMENT.md#agents-in-task-sandboxes) says for task agents, and the cloud only when a provider is on. The task stays there when it goes on later. Tell the conductor in its prompt when to choose which.
- A task agent cannot make others or delegate, and high-risk operations such as merging wait for you.
- It reaches only the task agents of its own task. A task makes at most ten, with sixty turns for all together.

Know the limits: access is per connector, not per repository, so a `dev` can push to every repository your token can, and the conductor names the repository. `sysop` needs AWS connected, unless the conductor asks for less than its whole access. A conductor waits inside its turn for a task agent, up to 55 minutes at a time, and a daemon restart ends both turns; you can continue them. Longer work and several jobs side by side come next ([design](architecture/CONDUCTOR_DESIGN.md)).
