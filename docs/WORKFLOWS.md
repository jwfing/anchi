# Workflows

A workflow is a fixed order of work for agents: develop, review, revise, check. You write it as a file in `~/.anchi/workflows/<id>.yaml`; the daemon follows it, starts each step in a task (and sandbox) of its own, and goes on after a restart. When a run ends, its sandboxes close at once; while it waits for you, they close after the usual idle time, and a resumed step gets its files back. Agents do the work inside a step. They do not choose the next step or what it may reach.

```bash
anchi workflow                                   # the workflows, and what is wrong with a file
anchi workflow start ship -i repo=acme/app -i request="Fix issue 123"
anchi workflow runs
anchi workflow show w-0123456789                 # its steps, their tasks and values
anchi workflow resume w-0123456789 --note "…"    # run the last step again after it stopped
anchi workflow cancel w-0123456789
```

## Example

```yaml
description: Develop a change and review it until it is ready to merge
input:
  repo: { required: true }
  request: { required: true }
vars: { pr: null, head: null, notes: null, rounds: 0 }
limits: { rounds: 5 }
start: [{ goto: developing }]
states:
  developing:
    run:
      agent: dev
      access: { github: write, linear: write }
      prompt: |
        In {{vars.repo}}: {{vars.request}}
        Work on a branch and open a pull request.
      result: { pr: pull-request }
    set: { pr: "{{result.pr}}" }
    next:
      - { when: "!result.ok", ask: "Development stopped: {{result.error}}" }
      - { goto: reviewing }
  reviewing:
    run:
      agent: reviewer
      access: { github: comment }
      pullRequest: vars.pr
      prompt: Review {{vars.pr}} and post the review as a comment on it.
      result:
        { verdict: [approve, request_changes], commit: commit, notes: text }
    set: { head: "{{result.commit}}", notes: "{{result.notes}}" }
    next:
      - { when: "!result.ok", ask: "The review stopped: {{result.error}}" }
      - { when: "result.verdict == 'approve'", goto: checking }
      - { goto: changes }
  changes:
    set: { rounds: "{{vars.rounds + 1}}" }
    next:
      - {
          when: "vars.rounds > limits.rounds",
          ask: "Still open after {{limits.rounds}} rounds",
        }
      - { goto: revising }
  revising:
    run:
      agent: dev
      access: { github: write, linear: write }
      continue: developing
      prompt: "The review of {{vars.pr}} asks for changes; push them to its branch.\n\n{{vars.notes}}"
    next:
      - { when: "!result.ok", ask: "The revision stopped: {{result.error}}" }
      - { goto: reviewing }
  checking:
    check: { pullRequest: vars.pr, protected: [".github/", "LICENSE"] }
    next:
      - {
          when: "!result.ok",
          ask: "Could not check {{vars.pr}}: {{result.error}}",
        }
      - {
          when: "result.repo != vars.repo || result.state != 'open'",
          ask: "{{vars.pr}} is not an open pull request of {{vars.repo}}",
        }
      - { when: "result.head != vars.head", goto: reviewing }
      - {
          when: "result.protected",
          ask: "Changes protected files: {{result.protected}}",
        }
      - {
          when: "result.checks == 'success'",
          done: "{{vars.pr}} is approved at {{vars.head}} and its checks pass",
        }
      - { ask: "Checks of {{vars.pr}}: {{result.checks}}" }
```

## States

`start` and each state's `next` list transitions; the first whose `when` holds is taken. A transition has one of `goto`, `done`, `fail` or `ask` (the run stops as **needs-you** with that text until you resume it), and may `set` variables. A state does one of these, or nothing but decide:

- `run` gives an agent a task.
  - `access` is **all** the task gets: the connectors in the agent's own file, its `approvals` and its `highRisk` exceptions do not apply, and it cannot delegate.
  - `result` names what the agent must hand in with the tool `anchi_submit_result`: `text`, `number`, `boolean`, `commit`, `pull-request`, or a list of allowed words. What it writes in its reply or in a comment does not count. An agent that forgets is asked once more; then `result.ok` is false.
  - `continue: <state>` goes on in the task that state started, with its files and conversation. Both need the same agent and `access`.
- `check` has Anchi read a pull request from GitHub itself: `result.repo`, `head`, `base`, `state` (`open`, `closed`, `merged`), `draft`, `checks` (`none`, `pending`, `success`, `failure`) and `protected`, the changed files among the paths you list (a folder ends in `/`). It waits up to `minutes` (default 60) for pending checks. Only a daemon on the host placement can do this.

`{{ … }}` holds an expression over `vars`, `limits` and, after work, `result`: comparison, `&&`, `||`, `!`, `??`, arithmetic and lists. A file is checked when it is loaded; an unknown name or state refuses it. A run keeps the version of the file it started with.

## When a login ends

A step with `aws` access needs a working AWS login on the computer the daemon runs on. When it has ended, the run stops as **needs-you** with the command to run, before the step starts or as soon as the proxy refuses a request of its task. Log in and leave it: within a minute the run goes on, an interrupted task in its own session with its files. Nothing is sent to AWS with expired credentials. A sandbox never needs a login of its own, wherever it runs.

## Access levels

| Level     | The task may                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `read`    | read; every write is refused. For AWS, reading secrets and issuing credentials is refused too                                        |
| `comment` | GitHub only: read, and comment on the pull request named by `pullRequest`; it cannot push, approve, merge, edit or comment elsewhere |
| `ask`     | read, and write once you approve each write                                                                                          |
| `write`   | write; high-risk operations still wait for you                                                                                       |

Anchi enforces the levels outside the sandbox. `slack` takes `read`, `ask` and `write`; the other connectors that work through tools are not in task sandboxes. `read` and `comment` need [task sandboxes](HOST_PLACEMENT.md#agents-in-task-sandboxes); a remote server refuses to start such a step. A request the proxy cannot read for certain counts as a write. Limits worth knowing:

- Levels apply to a connector, not to a repository: a `write` step can push to every repository your token can.
- `read` still reads everything your credential can read, S3 objects and Lambda environment variables included.
- Comments appear under the name of the user whose token is connected.
