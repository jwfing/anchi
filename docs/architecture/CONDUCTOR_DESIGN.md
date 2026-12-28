# Conductors, roles and task agents

**Status (2026-12-27): step 1 is built, with one role per task agent; [Roles](../ROLES.md) says how to use it. The rest is a proposal.** Where the text below differs from Roles, Roles describes what exists.

## Why

An agent file such as `dev` reads like a member of staff that is always there. It is not: on a computer with [task sandboxes](../HOST_PLACEMENT.md#agents-in-task-sandboxes) every task already has its own sandbox and home, removed when the work is over. What stays is a definition. The agents that do last are the ones the user talks to and that hand out work. So there are two things, not one:

|         | Conductor                                                         | Role                                                         |
| ------- | ----------------------------------------------------------------- | ------------------------------------------------------------ |
| Is      | an agent with a name, an inbox and notes                          | a definition; it never runs by itself                        |
| Made by | the user, with the agent builder                                  | shipped (`dev`, `reviewer`, `sysop`), edited or added        |
| Holds   | how the team works, in plain language; its sources; allowed roles | prompt, rules, skills, runtimes, the most access it may have |
| Shown   | always                                                            | in settings; only the task agents made from it are shown     |

A **job** is one piece of work a conductor accepted. A **task agent** is a sandboxed task made from roles for one part of a job, and is gone when that part is done.

## Roles

```yaml
# ~/.anchi/roles/reviewer.yaml
description: Reviews a pull request and reports real problems
runtimes: [codex, claude-code] # allowed, the first is the default
access: { github: comment } # the most a task agent of this role may get
prompt: { text: "You review pull requests. You did not write the code. …" }
rules: # added when the task's repository matches
  - { repos: ["my-company/*"], file: rules/company-review.md }
  - { repos: ["me/*"], file: rules/personal-review.md }
skills: []
egress: ["registry.npmjs.org"]
```

- `access` uses the levels workflows have today: `read`, `comment` (GitHub), `ask`, `write`.
- `rules` come on top of the repository's own `AGENTS.md` or `CLAUDE.md`.
- `runtimes` lets the conductor have one runtime review the other's work. Anchi knows which runtime made a pull request in the job, so the role may demand it: `notRuntimeOf: dev`.

**Several roles in one task agent.** A session has one runtime and one system prompt, so:

- the runtime must be allowed by every role; without a common one the spawn is refused;
- prompts and rules are joined in the order named, each under its role's heading;
- access is the union, the higher level per connector. That widens what one misled agent can do: `sysop` with `dev` can read production and push. A combination must therefore be listed by the user in the conductor's file; one role is the default;
- a role that reviews cannot be combined with one it reviews.

## Conductors

```yaml
# ~/.anchi/agents/lead.yaml
kind: conductor
runtime: claude-code
access: { github: read, slack: read } # its own; it does no work itself
roles: [dev, reviewer, sysop, [sysop, dev]] # single ones, and the allowed combinations
limits: { jobs: 5, agentsPerJob: 10, turnsPerJob: 60 }
prompt:
  text: |
    For a ticket, have a sysop find the cause first. If it is clear, show me the draft of the issue.
    After my yes, a dev fixes it and a reviewer on the other runtime reviews, until it is approved.
```

The workflow is what the prompt says. For each job the conductor writes a plan, and changes it as it learns more; there is no fixed graph.

### One job, one sub-conductor

The conductor the user talks to only takes in work, opens jobs and answers about them. Each job gets a **sub-conductor**: the same definition in a session of its own, so tickets do not mix and several go on at once. A sub-conductor makes task agents. It cannot open jobs or make conductors, so the depth is fixed: conductor, sub-conductor, task agent.

### Waiting costs nothing

A conductor is there all the time but does not run all the time. Making a task agent returns at once; the turn ends, and the daemon starts the next one when a task agent finishes, the user writes, a source has something new, or a timer the conductor set runs out. Events that come together start one turn. Its session is saved, so its sandbox may close meanwhile.

Tried live on 2026-12-27 with today's delegation in local sandboxes: one agent gave a read-only question to another, sent a follow-up to the same task and reported, in 80 seconds. That path works. But today a parent waits inside a tool call and holds its turn and its sandbox, and a daemon restart marks both tasks as failed. That cannot carry work of several hours, so this replaces it.

### What the daemon keeps

The plan, task agents, results, events not yet handled and spending of each job are in the daemon's database, not only in the session. After a restart, or when a session cannot be resumed, a sub-conductor goes on from that record. Every event is handled once, and a spawn has an id, so a repeated turn does not make the same task agent twice.

### Tools

| Tool             | For           | Does                                                                                    |
| ---------------- | ------------- | --------------------------------------------------------------------------------------- |
| `open_job`       | conductor     | starts a sub-conductor with the request                                                 |
| `spawn`          | sub-conductor | roles, task, repository or pull request, runtime, narrower access, where, result fields |
| `send`, `cancel` | both          | follow up in the same task agent or job, or end it                                      |
| `plan`           | sub-conductor | writes the job's plan, which the user sees                                              |
| `check_pr`       | sub-conductor | head, checks and protected files, read by Anchi itself                                  |
| `ask_user`       | both          | stops the job until the user answers                                                    |
| `finish`         | sub-conductor | ends the job with a result; its task agents end too                                     |

Task agents hand in their result with `anchi_submit_result`, as in workflows today.

## What Anchi enforces

A conductor reads tickets, messages and code that others wrote, and may be misled. It is therefore not trusted with any of this; the daemon and the proxy, outside every sandbox, are:

- only the user changes roles and conductors. A conductor may propose a change, as the builder does;
- a spawn gets the access of its roles or less, never more, whatever the conductor asks;
- `comment` holds for the one pull request named at the spawn;
- high-risk operations, merging among them, wait for the user as today;
- the limits per job count for all its task agents together;
- a verdict counts for the commit it names. What a conductor says about an approval is not an approval.

Known limit: access is per connector, not per repository. A task agent with `github: write` can push wherever the user's token can. Limiting it to the job's repository belongs in the proxy and should come early, since here a model chooses the repository.

## Where they run

The daemon stays on the user's computer. Conductors and sub-conductors run in local sandboxes. For task agents `spawn` takes `where: local | remote | auto`; the role may fix it. With `auto` the daemon chooses, not the model: local while there is room, else remote. Both have the same boundary, since a remote sandbox reaches the network only through the daemon. Traffic crosses the user's line twice, which is slow for big repositories, and the computer must stay awake.

## What becomes of what exists

| Today                 | Then                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Agent files           | keep working. One can be turned into a role or a conductor                                                         |
| Templates (`extends`) | unchanged; they only share settings between files                                                                  |
| Agent builder         | makes conductors and roles                                                                                         |
| `delegates`           | stays for existing agents                                                                                          |
| YAML workflows        | stay for unattended work in a fixed order; not extended. Access levels, results and pull request checks are shared |
| Triggers              | open a job at a conductor                                                                                          |
| Desktop's agent list  | conductors, jobs with their task agents, roles in settings                                                         |

## Order of work

1. **Roles and spawn:** role files, access ceiling, rules per repository, runtime choice, `spawn` from a conductor. Usable from the desktop's chat.
2. **Jobs:** sub-conductors, wake-up by events, plan and record, restart, limits.
3. **Desktop:** conductors, jobs, roles; the builder makes both.
4. **Remote and sources:** `where` per task agent (today the settings choose per agent id); Slack, Linear and GitHub sources open jobs.
5. **Per-repository access** in the proxy, earlier if a source that strangers can write to is connected.

## Decisions

Decided: the first version has one role per task agent, since combinations are cheap to add later and hard to take back; a conductor gets notes that last across jobs, and the user approves each, since a note can carry a misleading text from one job into the next.
