#!/usr/bin/env -S node --import tsx
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { styleText } from 'node:util';
import { homeLayout } from '@anchi/core';
import {
  addServer,
  APP_VERSION,
  connectOrStart,
  chosenServer,
  connectIfListening,
  connectRemote,
  daemonNotRunning,
  type DaemonClient,
  installAutostart,
  listServers,
  probeServer,
  removeServer,
  resolveServer,
  saveServer,
  serverName,
  type ServerTarget,
  tryConnect,
  uninstallAutostart,
  REPO_ROOT,
} from '@anchi/daemon';
import type {
  ConnectorId,
  ConnectorSecret,
  Notifications,
  SetupAction,
  TaskRow,
  WorkflowRun,
} from '@anchi/protocol';
import { TOKEN_CONNECTOR_IDS, type TokenConnectorId } from '@anchi/protocol';
import type { HostStatus, RuntimeId } from '@anchi/protocol';
import { Command } from 'commander';
import { sandboxesLeftText, TerminalRenderer } from './render.ts';
import { sanitizeJson, sanitizeLine, sanitizeLines } from '@anchi/core';
import { selfUpdate } from './update.ts';
import { waitUntilGone } from './stopwait.ts';
import { autoPublishWarning, suggestedRuntime, runtimeReady } from '@anchi/core';
import { runTui } from './tui/index.tsx';
import { loadKeyMap } from './tui/keyconfig.ts';
import { ACTIONS, CONTEXTS, keyLabel, KEYS_TEMPLATE } from './tui/keys.ts';
import {
  accessLines,
  GROUPS,
  type ReportLine,
  accessSummaryLines,
  usageLines,
} from './tui/reports.ts';
import type { UsageGroup } from '@anchi/protocol';

/** `--json` output: C1 controls and bidi overrides never reach a terminal or a pipe. */
const jsonOut = (value: unknown) => sanitizeJson(value);

/** Prints report lines, coloured on a terminal. */
function printReport(lines: ReportLine[]) {
  const colors = new Set(['red', 'yellow', 'green', 'gray']);
  for (const l of lines) {
    let text = l.text;
    if (process.stdout.isTTY) {
      if (l.bold) text = styleText('bold', text);
      if (l.dim) text = styleText('dim', text);
      if (l.color && colors.has(l.color)) text = styleText(l.color as 'red', text);
    }
    console.log(text);
  }
}

const layout = homeLayout();
const keysFile = join(layout.root, 'keybindings.json');

function fail(message: string): never {
  console.error(styleText('red', sanitizeLine(message)));
  process.exit(1);
}

/** Set before any command runs, from --server, ANCHI_SERVER or the saved choice. */
let server: ServerTarget = { kind: 'local' };

/** The daemon of the chosen server; a local one is started first if needed. */
function connect(): Promise<DaemonClient> {
  return server.kind === 'local' ? connectOrStart(layout) : connectRemote(server);
}

/** The daemon if it runs; a remote server's must, so its failure is reported. */
async function connectIfRunning(): Promise<DaemonClient | undefined> {
  return server.kind === 'local'
    ? tryConnect(layout)
    : connect().catch((e: Error) => fail(e.message));
}

/** Commands that act on this computer's files or login session, not on the server. */
function localOnly(what: string) {
  if (server.kind === 'remote') {
    fail(`${what} acts on this computer, not on ${server.name}; run it on the server itself`);
  }
}

async function withClient<T>(fn: (c: DaemonClient) => Promise<T>): Promise<T> {
  const client = await connect().catch((e: Error) => fail(e.message));
  try {
    return await fn(client);
  } catch (err) {
    fail((err as Error).message);
  } finally {
    client.close();
  }
}

/** Reads a line from the terminal without echoing it. */
function askSecret(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    const write = out._writeToOutput.bind(rl);
    // readline clears the line and redraws prompt + input on refresh: keep the prompt, drop
    // the input. A prompt written outside readline was erased by that redraw.
    out._writeToOutput = (s: string) =>
      write(s.startsWith(prompt) ? prompt : s.includes('\n') ? '\n' : '');
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function ask(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function taskLine(t: TaskRow): string {
  const color = {
    queued: 'blue',
    running: 'yellow',
    done: 'green',
    failed: 'red',
    cancelled: 'gray',
  } as const;
  return `${styleText(color[t.status], t.status.padEnd(10))}${t.id}  @${t.agentId.padEnd(12)} ${sanitizeLine(t.title).slice(0, 60)}${
    t.links.length ? `  ${t.links.map(sanitizeLine).join(' ')}` : ''
  }`;
}

/** Streams a task's events until its current turn ends. */
async function follow(client: DaemonClient, task: TaskRow, verbose: boolean): Promise<TaskRow> {
  const renderer = new TerminalRenderer(process.stdout, verbose);
  let last = 0;
  const off = client.on('event', ({ taskId, seq, event }) => {
    if (taskId !== task.id || seq === undefined || seq <= last) return;
    last = seq;
    renderer.render(event);
  });
  // The stored transcript arrives in pages: one can be larger than a frame allows.
  let after = 0;
  for (;;) {
    const page = await client.call('tasks.events', { taskId: task.id, afterSeq: after });
    if (!page.length) break;
    for (const e of page) {
      after = e.seq;
      if (e.seq > last) {
        last = e.seq;
        renderer.render(e.event);
      }
    }
  }
  const done = await client.call('tasks.wait', { taskId: task.id });
  off();
  renderer.flush();
  return done;
}

const program = new Command('anchi').description('Anchi (安栖): a secured agent team');
const appVersion = APP_VERSION;
program.version(appVersion);
program
  .option(
    '--server <target>',
    'the server to use: local, a name from anchi server ls, instabox:<machine> or ssh:<[user@]host> (default: ANCHI_SERVER, else the saved one, else local)',
  )
  .hook('preAction', () => {
    try {
      server = chosenServer(layout.root, (program.opts() as { server?: string }).server);
    } catch (err) {
      fail((err as Error).message);
    }
  });

/** The saved servers, `*` before the one in use; a target in use that is not saved comes last. */
function printServers() {
  const using = serverName(server);
  const servers = listServers(layout.root);
  if (!servers.some((s) => s.target === using)) servers.push({ name: using, target: using });
  const width = Math.max(...servers.map((s) => s.name.length));
  for (const s of servers) {
    const where = s.target === 'local' ? 'this computer' : s.name === s.target ? '' : s.target;
    console.log(`${s.target === using ? '*' : ' '} ${s.name.padEnd(width)}  ${where}`.trimEnd());
  }
}

/** The result of `fn`, or its error as the failure of the command. */
function orFail<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    fail((err as Error).message);
  }
}

const serverCmd = program
  .command('server [server]')
  .description(
    'List the saved servers, * before the one in use, or use one: local, a saved name, instabox:<machine> or ssh:<[user@]host>',
  )
  .action(async (choice?: string) => {
    if (choice === undefined) return printServers();
    const chosen = orFail(() => resolveServer(layout.root, choice));
    if (chosen.kind === 'remote') {
      const probe = await probeServer(chosen);
      if (probe.kind === 'bridge-missing') {
        fail(`${probe.detail}; install Anchi there from a checkout: ${probe.hint}`);
      }
      if (probe.kind !== 'ok') fail(probe.detail);
    }
    saveServer(layout.root, chosen);
    console.log(`using ${chosen.kind === 'local' ? 'the daemon on this computer' : chosen.name}`);
  });
serverCmd
  .command('ls')
  .description('List the saved servers, * before the one in use')
  .action(printServers);
serverCmd
  .command('add <name> <target>')
  .description(
    'Save a remote server under a short name: instabox:<machine> or ssh:<[user@]host>, any Debian or Ubuntu host SSH reaches with a key',
  )
  .action((name: string, target: string) => {
    const added = orFail(() => addServer(layout.root, name, target));
    console.log(`saved ${added.name} (${added.target}); use it with: anchi server ${added.name}`);
  });
serverCmd
  .command('rm <name>')
  .description('Forget a saved server; local is used from then on if it was in use')
  .action((name: string) => {
    const removed = orFail(() => removeServer(layout.root, name));
    const local =
      removed.target === serverName(server) ? '; using the daemon on this computer' : '';
    console.log(`removed ${removed.name} (${removed.target})${local}`);
  });

program
  .command('update')
  .description('Update this installation to the latest release')
  .option('--check', 'Check for a newer version without installing')
  .action(async (options: { check?: boolean }) => {
    await selfUpdate(REPO_ROOT, appVersion, options.check).catch((e: Error) => fail(e.message));
  });

program
  .command('tui', { isDefault: true })
  .description('Open the full-screen client (starts the daemon if needed)')
  .action(async () => {
    const client = await connect().catch((e: Error) => fail(e.message));
    await runTui(client, keysFile);
  });

const keysCmd = program
  .command('keys')
  .description(`Key bindings of the TUI: the defaults merged with ${keysFile}`)
  .action(() => {
    const { keymap, warnings } = loadKeyMap(keysFile);
    console.log(`${keysFile}${existsSync(keysFile) ? '' : ' (absent: defaults)'}`);
    console.log(`leader ${keyLabel(keymap.leader)}`);
    for (const ctx of CONTEXTS) {
      console.log(`\n${ctx}`);
      for (const [keys, action] of keymap.contexts[ctx]) {
        console.log(`  ${keyLabel(keys).padEnd(14)} ${action.padEnd(24)} ${ACTIONS[action].title}`);
      }
    }
    for (const w of warnings) console.log(styleText('yellow', `\nskipped: ${w}`));
    if (warnings.length) process.exitCode = 1;
  });
keysCmd
  .command('init')
  .description('Write a starting keybindings.json (the leader and an example)')
  .action(() => {
    if (existsSync(keysFile)) fail(`${keysFile} exists; edit it, or remove it to start again`);
    mkdirSync(dirname(keysFile), { recursive: true });
    writeFileSync(keysFile, KEYS_TEMPLATE, { flag: 'wx' });
    console.log(`wrote ${keysFile}; the TUI picks up changes while it runs`);
  });

program
  .command('run <agent> <text...>')
  .description('Give an agent a task and stream it until the turn ends')
  .option('-v, --verbose', 'show tool output')
  .action((agentId: string, words: string[], opts: { verbose?: boolean }) =>
    withClient(async (client) => {
      const task = await client.call('tasks.create', { agentId, text: words.join(' ') });
      const done = await follow(client, task, Boolean(opts.verbose));
      console.log(taskLine(done));
      if (done.status !== 'done') process.exitCode = 1;
    }),
  );

program
  .command('send <task> <text...>')
  .description('Send a follow-up to a task')
  .option('-v, --verbose', 'show tool output')
  .action((taskId: string, words: string[], opts: { verbose?: boolean }) =>
    withClient(async (client) => {
      const task = await client.call('tasks.send', { taskId, text: words.join(' ') });
      const done = await follow(client, task, Boolean(opts.verbose));
      console.log(taskLine(done));
      if (done.status !== 'done') process.exitCode = 1;
    }),
  );

program
  .command('retry <task>')
  .description('Run a failed or cancelled task again: continue its session, or start over')
  .option('--fresh', 'start over: a new task with the same request')
  .option('-v, --verbose', 'show tool output')
  .action((taskId: string, opts: { fresh?: boolean; verbose?: boolean }) =>
    withClient(async (client) => {
      const task = await client.call('tasks.retry', { taskId, fresh: opts.fresh === true });
      if (task.id !== taskId) console.log(`started again as ${task.id}`);
      const done = await follow(client, task, Boolean(opts.verbose));
      console.log(taskLine(done));
      if (done.status !== 'done') process.exitCode = 1;
    }),
  );

program
  .command('audit <task>')
  .description(
    "A task's external access: hosts requested, credentials injected, refusals (egress audit log)",
  )
  .option('--json', 'the full report as JSON')
  .action((taskId: string, opts: { json?: boolean }) =>
    withClient(async (client) => {
      const a = await client.call('tasks.audit', { taskId });
      if (opts.json) return console.log(jsonOut(a));
      printReport(accessLines(a, process.stdout.columns || 120));
    }),
  );

program
  .command('access')
  .description('External access of every agent over a period: hosts, injections, refusals')
  .option('--since <age>', 'period, e.g. 24h or 7d', '7d')
  .option('--json', 'the summary as JSON')
  .action((opts: { since: string; json?: boolean }) =>
    withClient(async (client) => {
      const age = /^(\d+)([hd])$/.exec(opts.since);
      if (!age) fail('--since takes a number of hours or days, such as 24h or 7d');
      const ms = Number(age![1]) * (age![2] === 'h' ? 3_600_000 : 86_400_000);
      const summary = await client.call('access.summary', { since: Date.now() - ms });
      if (opts.json) return console.log(jsonOut(summary));
      const lines = accessSummaryLines(summary, 0, process.stdout.columns || 120);
      printReport(
        lines.map((l, i) => (i === 0 ? { ...l, text: `External access, last ${opts.since}` } : l)),
      );
    }),
  );

program
  .command('usage')
  .description('Token use by agent, model, runtime or day, and the subscription limits last seen')
  .option('--since <age>', 'period, e.g. 24h or 7d', '7d')
  .option('--by <group>', 'agent, model, runtime or day', 'agent')
  .option('--json', 'totals and limits as JSON')
  .action((opts: { since: string; by: string; json?: boolean }) =>
    withClient(async (client) => {
      const age = /^(\d+)([hd])$/.exec(opts.since);
      if (!age) fail('--since takes a number of hours or days, such as 24h or 7d');
      if (!GROUPS.includes(opts.by as UsageGroup)) fail('--by takes agent, model, runtime or day');
      const ms = Number(age![1]) * (age![2] === 'h' ? 3_600_000 : 86_400_000);
      const by = opts.by as UsageGroup;
      const [rows, quota] = await Promise.all([
        client.call('usage.summary', { since: Date.now() - ms, by }),
        client.call('usage.quota').catch(() => []),
      ]);
      if (opts.json) return console.log(jsonOut({ since: opts.since, by, rows, quota }));
      const lines = usageLines(rows, quota, 0, by, process.stdout.columns || 120);
      // The period label of the screen does not fit a free --since: name it as asked.
      printReport(
        lines.map((l) =>
          l.text.startsWith('Tokens, ')
            ? { ...l, text: `Tokens, last ${opts.since}, by ${by}` }
            : l,
        ),
      );
    }),
  );

program
  .command('tasks')
  .description('List tasks, newest first')
  .option('-a, --agent <id>')
  .option('-s, --status <status>', 'queued, running, done, failed or cancelled')
  .option('-q, --search <words>', 'words in the title or result')
  .option('--since <age>', 'created within, e.g. 24h or 7d')
  .option('-n, --limit <n>', 'how many', '50')
  .option('--json', 'Print the task array as JSON')
  .action(
    (opts: {
      agent?: string;
      status?: string;
      search?: string;
      since?: string;
      limit: string;
      json?: boolean;
    }) =>
      withClient(async (client) => {
        const age = opts.since ? /^(\d+)([hd])$/.exec(opts.since) : null;
        if (opts.since && !age) fail('--since takes a number of hours or days, such as 24h or 7d');
        const since = age
          ? Date.now() - Number(age[1]) * (age[2] === 'h' ? 3600_000 : 86_400_000)
          : undefined;
        const list = await client.call('tasks.search', {
          agentId: opts.agent,
          status: opts.status as TaskRow['status'] | undefined,
          text: opts.search,
          since,
          limit: Number(opts.limit) || 50,
        });
        if (opts.json) console.log(jsonOut(list));
        else for (const t of list) console.log(taskLine(t));
      }),
  );

program
  .command('rm <task>')
  .description('Delete a finished task, the tasks it delegated and their transcripts')
  .action((taskId: string) =>
    withClient(async (client) => {
      const { deleted, sandboxesLeft } = await client.call('tasks.delete', { taskId });
      console.log(`deleted ${deleted} task(s)`);
      if (sandboxesLeft) console.error(sandboxesLeftText(sandboxesLeft));
    }),
  );

program
  .command('scan <task>')
  .description("Credential-invariant scan of a task's live cell")
  .action(async (taskId: string) => {
    await withClient(async (client) => {
      const r = await client.call('tasks.scan', { taskId });
      console.log(
        r.clean
          ? styleText(
              'green',
              `clean: no real credential in ${r.files} files or the cell's processes`,
            )
          : styleText('red', `FOUND: ${JSON.stringify(r.findings)}`),
      );
      if (!r.clean) process.exitCode = 1;
    });
  });

const workflowLine = (r: WorkflowRun) =>
  `${r.status.padEnd(10)} ${r.id}  ${r.workflow.padEnd(16)} ${r.state ?? '-'}${
    r.reason ? `  ${sanitizeLine(r.reason).slice(0, 200)}` : ''
  }`;

program
  .command('roles')
  .description('Roles conductors make task agents from: shipped ones and those in ~/.anchi/roles')
  .action(() =>
    withClient(async (client) => {
      for (const r of await client.call('roles.list')) {
        const access = Object.entries(r.access).map(([c, level]) => `${c}: ${level}`);
        console.log(
          `${r.id.padEnd(16)} ${r.file ? 'yours  ' : 'shipped'}  ${r.runtimes.join(', ')}  ` +
            `${access.join(', ') || 'no access'}  ${sanitizeLine(r.description)}`,
        );
        if (r.error) console.log(styleText('red', r.error));
      }
    }),
  );

const sandboxes = program
  .command('sandboxes')
  .description(
    'Where tasks run: Docker Sandboxes on this computer, and a cloud provider if chosen',
  );

async function printSandboxes(client: DaemonClient) {
  const s = await client.call('sandboxes.settings');
  if (!s.on) return console.log('off: turn them on with anchi sandboxes set');
  const words = { local: 'this computer', remote: 'the cloud' };
  console.log(
    `cloud: ${s.cloud ?? 'off'} · task agents: ${s.taskAgents ? words[s.taskAgents] : 'differs per role'}`,
  );
  for (const p of await client.call('sandboxes.status'))
    console.log(`${p.backend.padEnd(10)} ${p.problem ? sanitizeLine(p.problem) : 'ready'}`);
}

sandboxes.action(() => withClient(printSandboxes));
sandboxes
  .command('set')
  .description('Choose the cloud provider and where task agents run by default')
  .option('--cloud <provider>', 'instabox (billed to your account there) or off')
  .option('--task-agents <place>', 'local or remote')
  .action((opts: { cloud?: string; taskAgents?: string }) =>
    withClient(async (client) => {
      const now = await client.call('sandboxes.settings');
      const cloud = opts.cloud === undefined ? now.cloud : opts.cloud === 'off' ? null : opts.cloud;
      if (cloud && !now.taskAgents && !opts.taskAgents)
        throw new Error('roles differ now: say --task-agents local or remote');
      await client.call('sandboxes.update', {
        cloud: cloud as typeof now.cloud,
        taskAgents: (opts.taskAgents ?? (cloud ? now.taskAgents : 'local') ?? 'local') as
          'local' | 'remote',
      });
      await printSandboxes(client);
    }),
  );
const workflowCmd = program
  .command('workflow')
  .description('Workflows of agents, from ~/.anchi/workflows, and their runs');
workflowCmd.action(() =>
  withClient(async (client) => {
    const list = await client.call('workflows.list');
    if (!list.length)
      return console.log(`no workflows; add a file to ${layout.workflowsDir} (docs/WORKFLOWS.md)`);
    for (const w of list) {
      const input = w.input.map((i) => (i.required ? i.name : `[${i.name}]`)).join(' ');
      console.log(`${w.id.padEnd(20)} ${sanitizeLine(w.description)}  input: ${input || 'none'}`);
      if (w.error) console.log(styleText('red', w.error));
    }
  }),
);
workflowCmd
  .command('start <workflow>')
  .description('Start a run; it goes on in the daemon')
  .option(
    '-i, --input <name=value>',
    'an input of the workflow; repeat for more',
    (value: string, all: string[]) => [...all, value],
    [] as string[],
  )
  .action((workflow: string, opts: { input: string[] }) => {
    const input: Record<string, string> = {};
    for (const pair of opts.input) {
      const at = pair.indexOf('=');
      if (at < 1) fail('--input takes name=value');
      input[pair.slice(0, at)] = pair.slice(at + 1);
    }
    return withClient(async (client) => {
      const run = await client.call('workflows.start', { workflow, input });
      console.log(workflowLine(run));
      if (run.status !== 'running') process.exitCode = 1;
    });
  });
workflowCmd
  .command('runs')
  .description('List runs, newest first')
  .option('--json', 'Print the run array as JSON')
  .action((opts: { json?: boolean }) =>
    withClient(async (client) => {
      const runs = await client.call('workflows.runs', {});
      if (opts.json) return console.log(jsonOut(runs));
      for (const r of runs) console.log(workflowLine(r));
    }),
  );
workflowCmd
  .command('show <run>')
  .description("A run's steps, their tasks and its values")
  .option('--json', 'Print the run as JSON')
  .action((runId: string, opts: { json?: boolean }) =>
    withClient(async (client) => {
      const run = await client.call('workflows.get', { runId });
      if (opts.json) return console.log(jsonOut(run));
      console.log(workflowLine(run));
      for (const s of run.steps)
        console.log(
          `  ${new Date(s.startedAt).toLocaleString()}  ${s.state.padEnd(20)} ${s.task ?? 'check'}`,
        );
      for (const [name, value] of Object.entries(run.vars))
        console.log(`  ${name} = ${sanitizeLine(JSON.stringify(value) ?? '').slice(0, 300)}`);
    }),
  );
workflowCmd
  .command('cancel <run>')
  .description('End a run and cancel the task it waits for')
  .action((runId: string) =>
    withClient(async (client) =>
      console.log(workflowLine(await client.call('workflows.cancel', { runId }))),
    ),
  );
workflowCmd
  .command('resume <run>')
  .description('Run the last step of a stopped run again, or another of its steps')
  .option('--at <state>', 'the step to run instead')
  .option('--note <text>', "added to the request of the step's agent")
  .action((runId: string, opts: { at?: string; note?: string }) =>
    withClient(async (client) =>
      console.log(
        workflowLine(
          await client.call('workflows.resume', { runId, state: opts.at, note: opts.note }),
        ),
      ),
    ),
  );

const skillsCmd = program.command('skills').description('Skills agents can use');
skillsCmd.action(() =>
  withClient(async (client) => {
    const list = await client.call('skills.list');
    if (!list.length)
      return console.log('no skills; add one with `anchi skills add <dir or GitHub URL>`');
    for (const s of list) {
      console.log(
        `${s.id.padEnd(20)} ${sanitizeLine(s.description).slice(0, 60)}  ${s.commit ? `${sanitizeLine(s.source)} @ ${s.commit.slice(0, 10)}` : 'local'}`,
      );
    }
  }),
);
skillsCmd
  .command('add <source>')
  .description(
    'From a local directory with SKILL.md, or a GitHub URL (pinned to its commit); a directory or repository of skills adds each one',
  )
  .option('--id <id>', 'the id of a single skill')
  .action((source: string, opts: { id?: string }) =>
    withClient(async (client) => {
      const { added, skipped } = await client.call('skills.add', { source, id: opts.id });
      for (const s of added)
        console.log(`added ${s.id}${s.commit ? ` at ${s.commit.slice(0, 10)}` : ''}`);
      for (const s of skipped) console.log(`skipped ${sanitizeLine(s)}`);
    }),
  );
skillsCmd
  .command('update [id]')
  .description('Update GitHub skills to the latest commit of their URL, after showing what changes')
  .option('-y, --yes', 'update without asking')
  .action((id: string | undefined, opts: { yes?: boolean }) =>
    withClient(async (client) => {
      const ids = id
        ? [id]
        : (await client.call('skills.list')).filter((s) => s.commit).map((s) => s.id);
      if (!ids.length) return console.log('no skill was added from a URL');
      for (const sid of ids) {
        const u = await client.call('skills.checkUpdate', { id: sid });
        if (u.upToDate) {
          console.log(`${sid}: up to date (${u.latest.slice(0, 10)})`);
          continue;
        }
        console.log(
          `${sid}: ${u.current?.slice(0, 10) ?? '?'} → ${u.latest.slice(0, 10)}  ${sanitizeLine(u.url)}`,
        );
        for (const [label, files] of [
          ['added', u.added],
          ['changed', u.changed],
          ['removed', u.removed],
        ] as const) {
          if (files.length) console.log(`  ${label}: ${files.map(sanitizeLine).join(', ')}`);
        }
        if (!opts.yes && (await ask(`update ${sid}? [y/N] `)).trim().toLowerCase() !== 'y')
          continue;
        await client.call('skills.update', { id: sid, commit: u.latest });
        console.log(`  updated to ${u.latest.slice(0, 10)}`);
      }
    }),
  );
skillsCmd
  .command('rm <id>')
  .description('Remove a skill; agents that list it fail to start until it is removed from them')
  .action((id: string) =>
    withClient(async (client) => {
      await client.call('skills.remove', { id });
      console.log(`removed ${sanitizeLine(id)}`);
    }),
  );

program
  .command('triggers')
  .description("Agents' schedules and polls, with their next run and last result")
  .action(() =>
    withClient(async (client) => {
      const list = await client.call('triggers.list');
      if (!list.length) return console.log('no triggers; add `triggers:` to an agent');
      const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '-');
      for (const t of list) {
        console.log(
          `@${t.agentId.padEnd(12)} ${t.kind.padEnd(9)} ${sanitizeLine(t.spec).padEnd(24)} next ${when(t.nextRun)}  last ${when(t.lastRun)}  ${sanitizeLine(t.lastResult ?? '')}`,
        );
      }
    }),
  );

program
  .command('approvals')
  .description('Writes waiting for your approval')
  .option('--json', 'Print the pending approval array as JSON')
  .action((opts: { json?: boolean }) =>
    withClient(async (client) => {
      const list = await client.call('approvals.list');
      if (opts.json) return console.log(jsonOut(list));
      if (!list.length) return console.log('no writes waiting for approval');
      for (const a of list) {
        console.log(
          `${a.id}  @${sanitizeLine(a.agent)} ${sanitizeLine(a.task)}  ${sanitizeLine(a.connector)}: ${sanitizeLine(a.operation)}`,
        );
        if (a.reason) console.log(`    why: ${sanitizeLine(a.reason)}`);
        if (a.origin) console.log(`    started by: ${sanitizeLine(a.origin)}`);
        for (const line of sanitizeLines(a.summary)) console.log(`    ${line}`);
      }
    }),
  );

for (const [name, allow] of [
  ['approve', true],
  ['deny', false],
] as const) {
  program
    .command(`${name} <id>`)
    .description(`${allow ? 'Approve' : 'Deny'} a write waiting for approval`)
    .action((id: string) =>
      withClient(async (client) => {
        await client.call('approvals.decide', { id, allow });
        console.log(allow ? 'approved' : 'denied');
      }),
    );
}

program
  .command('cancel <task>')
  .description('Cancel a running or queued task; its work and transcript are kept')
  .action(async (taskId: string) => {
    await withClient((client) => client.call('tasks.cancel', { taskId }));
    console.log(
      `Cancellation requested for ${sanitizeLine(taskId)}; check its status for confirmation.`,
    );
  });

const agentsCmd = program
  .command('agents')
  .description('List or manage agents')
  .option('--json', 'Print the agent array as JSON');
const teamCmd = program
  .command('team')
  .description('Manage peer teams and legacy remote execution members');
teamCmd
  .command('network')
  .description('Configure this daemon’s mutually authenticated peer listener')
  .requiredOption('--label <label>', 'Machine name in the team directory')
  .requiredOption('--address <url>', 'tls://host:port reachable from all team machines')
  .option('--listen <host>', 'Local bind address', '0.0.0.0')
  .option('--port <port>', 'Local listening port', '9847')
  .action((opts) =>
    withClient(async (client) => {
      const record = await client.call('peers.configure', {
        label: opts.label,
        address: opts.address,
        listen: opts.listen,
        port: Number(opts.port),
      });
      console.log(`${sanitizeLine(record.label)} · ${record.node} · ${record.address}`);
    }),
  );
teamCmd
  .command('peers')
  .description('Show the synchronized team directory')
  .option('--json', 'Print nodes and global agent ids as JSON')
  .action((opts) =>
    withClient(async (client) => {
      const directory = await client.call('peers.directory');
      if (opts.json) {
        console.log(JSON.stringify(sanitizeJson(directory), null, 2));
        return;
      }
      if (!directory.configured)
        console.log('Configure this machine with anchi team network first.');
      for (const node of directory.nodes) {
        console.log(
          `${sanitizeLine(node.label)} · ${node.online ? 'online' : 'offline'} · ${node.node}`,
        );
        for (const agent of node.agents)
          console.log(
            `  ${node.node}/${agent.id}/${agent.generation}  ${sanitizeLine(agent.name)}`,
          );
      }
    }),
  );
teamCmd
  .command('join <server>')
  .description('Pair with a configured machine through its owner connection; discover its team')
  .option('-y, --yes', 'Trust the machine and its team without prompting')
  .action((name: string, opts: { yes?: boolean }) =>
    withClient(async (client) => {
      const target = resolveServer(layout.root, name);
      const remote =
        target.kind === 'local' ? await connectOrStart(layout) : await connectRemote(target);
      try {
        const own = await client.call('peers.identity');
        const peer = await remote.call('peers.identity');
        if (own.node === peer.node) throw new Error('Choose a different machine.');
        console.log(
          `Trust ${sanitizeLine(peer.label)} (${peer.node}) at ${peer.address}. Its daemon may assign work, relay its task approvals and change team membership.`,
        );
        if (
          !opts.yes &&
          (!process.stdin.isTTY ||
            (await ask('Join this trusted machine and its team? [y/N] ')).toLowerCase() !== 'y')
        )
          return;
        await client.call('peers.admit', { record: peer });
        await remote.call('peers.admit', { record: own });
        console.log(
          'Paired. Direct peer traffic requires the advertised addresses to be reachable.',
        );
      } finally {
        remote.close();
      }
    }),
  );
teamCmd
  .command('revoke <node>')
  .description('Revoke a machine identity throughout the reachable team')
  .option('-y, --yes', 'Revoke without prompting')
  .action((node: string, opts: { yes?: boolean }) =>
    withClient(async (client) => {
      if (
        !opts.yes &&
        (!process.stdin.isTTY ||
          (
            await ask(
              `Permanently revoke ${sanitizeLine(node)}? Running work there is not cancelled. [y/N] `,
            )
          ).toLowerCase() !== 'y')
      )
        return;
      await client.call('peers.remove', { node });
      console.log('Revocation saved; disconnected members learn it when they reconnect.');
    }),
  );
agentsCmd
  .command('delegates <id>')
  .description('List or edit which agents this agent may delegate work to')
  .option('--allow <agent>', 'Add one agent to the delegation allowlist')
  .option('--revoke <agent>', 'Remove one agent from the delegation allowlist')
  .option('--clear', 'Revoke all delegation, including inherited grants')
  .option('--preview', 'Review the change without saving')
  .option('-y, --yes', 'Save the reviewed change without an interactive prompt')
  .action(
    (
      agentId: string,
      opts: { allow?: string; revoke?: string; clear?: boolean; preview?: boolean; yes?: boolean },
    ) =>
      withClient(async (client) => {
        const changes = [opts.allow, opts.revoke, opts.clear].filter((v) => v !== undefined).length;
        if (changes > 1) throw new Error('choose only one of --allow, --revoke or --clear');
        const settings = await client.call('agents.settings', { agentId });
        if (!settings.editable) throw new Error(settings.reason ?? 'agent is not editable');
        if (!changes) {
          console.log(
            settings.fixed.delegates.map((id) => `@${sanitizeLine(id)}`).join(', ') ||
              'no delegation allowed',
          );
          return;
        }
        const current = settings.current.delegates;
        if (current === undefined)
          throw new Error('Update this machine’s daemon to edit delegation with this command.');
        const delegates = opts.clear
          ? []
          : opts.allow !== undefined
            ? [...new Set([...current, opts.allow])]
            : current.filter((id) => id !== opts.revoke);
        const patch = { delegates };
        const preview = await client.call('agents.update', { agentId, patch });
        console.log(
          sanitizeLine(agentId) +
            ' delegation: ' +
            delegates.map((id) => '@' + sanitizeLine(id)).join(', '),
        );
        console.log(sanitizeLines(preview.diff).join('\n') || 'No change.');
        for (const warning of preview.warnings) console.log(`Warning: ${sanitizeLine(warning)}`);
        if (preview.errors.length) throw new Error(preview.errors.map(sanitizeLine).join('; '));
        if (opts.preview || !preview.diff) return;
        if (!opts.yes && !process.stdin.isTTY)
          throw new Error('Review with --preview, then use --yes to save without a terminal');
        if (
          !opts.yes &&
          (await ask(`Save delegation for @${sanitizeLine(agentId)}? [y/N] `))
            .trim()
            .toLowerCase() !== 'y'
        )
          return;
        await client.call('agents.update', { agentId, patch, apply: true, base: preview.base });
        console.log(`Saved delegation for @${sanitizeLine(agentId)}.`);
      }),
  );
teamCmd
  .command('nodes')
  .description('List execution nodes saved on the team coordinator')
  .action(() =>
    withClient(async (client) => {
      for (const node of await client.call('team.nodes'))
        console.log(`${node.name}\t${node.target}`);
    }),
  );
teamCmd
  .command('add <id>')
  .description('Add a team member using an existing agent on an execution node')
  .requiredOption('--node <name>', 'Saved server alias on the coordinator')
  .requiredOption('--agent <id>', 'Existing agent id on that node')
  .option('--preview', 'Review the member configuration without saving')
  .option('-y, --yes', 'Save without an interactive prompt')
  .action(
    (agentId: string, opts: { node: string; agent: string; preview?: boolean; yes?: boolean }) =>
      withClient(async (client) => {
        const p = await client.call('team.preview', {
          agentId,
          execution: { server: opts.node, agent: opts.agent },
        });
        try {
          console.log(p.agentYaml);
          for (const warning of p.warnings) console.log(`Warning: ${sanitizeLine(warning)}`);
          if (p.errors.length) throw new Error(p.errors.join('; '));
          if (opts.preview) return;
          if (!opts.yes && !process.stdin.isTTY)
            throw new Error('Review with --preview, then use --yes to save without a terminal');
          if (
            !opts.yes &&
            (await ask(`Add @${agentId} to this team? [y/N] `)).toLowerCase() !== 'y'
          )
            return;
          await client.call('builder.apply', { proposalId: p.id });
          console.log(
            `Added @${agentId} on ${opts.node}. Assign work with anchi run ${agentId} "your task".`,
          );
        } finally {
          await client.call('builder.discard', { proposalId: p.id });
        }
      }),
  );
agentsCmd
  .command('create <id>')
  .description('Review and create a starter agent without a model call')
  .requiredOption('--runtime <runtime>', 'codex, claude-code or hermes')
  .option('--preview', 'Print the proposal without saving it')
  .option('-y, --yes', 'Save the reviewed starter without an interactive prompt')
  .action((agentId: string, opts: { runtime: RuntimeId; preview?: boolean; yes?: boolean }) =>
    withClient(async (client) => {
      const p = await client.call('agents.createPreview', { agentId, runtime: opts.runtime });
      try {
        console.log(p.agentYaml);
        for (const warning of p.warnings) console.log(`Warning: ${sanitizeLine(warning)}`);
        if (p.errors.length) throw new Error(p.errors.join('; '));
        if (opts.preview) return;
        if (!opts.yes && !process.stdin.isTTY)
          throw new Error('Review with --preview, then use --yes to save without a terminal');
        if (!opts.yes && (await ask(`Save @${agentId}? [y/N] `)).toLowerCase() !== 'y') return;
        await client.call('builder.apply', { proposalId: p.id });
        console.log(
          `Created @${agentId}. Run: anchi run ${agentId} "Explain what tools you have access to. Do not change anything."`,
        );
      } finally {
        await client.call('builder.discard', { proposalId: p.id });
      }
    }),
  );
agentsCmd
  .command('rm <id>')
  .description('Delete an agent with its tasks and its files in the guest')
  .option('-y, --yes', 'delete without typing the id')
  .action((id: string, opts: { yes?: boolean }) => deleteAgentCli(id, opts.yes === true));
agentsCmd
  .command('allow-host <id> <host>')
  .description("Add one host to an agent's egress list (a host its cells were refused)")
  .action((id: string, host: string) =>
    withClient(async (client) => {
      const r = await client.call('agents.allowHost', { agentId: id, host });
      console.log(`@${id} may now reach: ${r.egress.join(', ')} (from its next cell)`);
    }),
  );
agentsCmd.action((opts: { json?: boolean }) =>
  withClient(async (client) => {
    const list = await client.call('agents.list');
    if (opts.json) return console.log(jsonOut(list));
    for (const a of list) {
      const extra = a.error
        ? styleText('red', ` ${sanitizeLine(a.error)}`)
        : a.execution
          ? ` ${a.execution.server}/@${a.execution.agent}`
          : ` ${a.runtime ?? '-'} · ${a.connectors.join(',') || '-'} · ${a.image}`;
      console.log(`${a.id.padEnd(14)} ${a.status.padEnd(8)}${extra}`);
    }
  }),
);

async function deleteAgentCli(id: string, yes: boolean) {
  await withClient(async (client) => {
    const p = await client.call('agents.deletePreview', { agentId: id });
    console.log(`Deleting @${p.agentId} deletes, and nothing can bring back:`);
    console.log(`  ${p.exists ? 'its agent file' : 'its agent file: already gone'}`);
    console.log(
      `  ${p.tasks} task(s) and their transcripts, with ${p.delegated} task(s) other agents did for them`,
    );
    if (p.running)
      console.log(styleText('yellow', `  ${p.running} running or queued: cancelled first`));
    if (p.triggers) console.log(`  ${p.triggers} trigger(s)`);
    console.log(
      '  in the guest: its home (work directory, sessions), its skills and its policy rules',
    );
    if (p.delegatedBy.length || p.delegatedByTemplates.length)
      console.log(
        `It is removed from the delegates of ${[...p.delegatedBy.map((a) => `@${a}`), ...p.delegatedByTemplates.map((t) => `template ${t}`)].join(', ')}.`,
      );
    console.log(styleText('green', 'Kept: the audit logs.'));
    if (!yes && (await ask(`Type ${p.agentId} to confirm: `)).trim() !== p.agentId) {
      return console.log('not deleted');
    }
    const r = await client.call('agents.delete', { agentId: p.agentId, confirm: p.agentId });
    console.log(
      `deleted @${r.agentId}: ${r.deletedTasks} task(s)${r.editedAgents.length || r.editedTemplates.length ? `; delegates edited in ${[...r.editedAgents, ...r.editedTemplates.map((t) => `template ${t}`)].join(', ')}` : ''}`,
    );
    for (const w of r.warnings) console.log(styleText('yellow', w));
    if (r.warnings.length) process.exitCode = 1;
  });
}

const setup = program.command('setup').description('Runtime and connector setup');

setup
  .command('prepare')
  .description(
    'Prepare the environment, credential storage and one runtime; resume completed steps',
  )
  .option('--runtime <runtime>', 'codex, claude-code or hermes (default: detected login)')
  .option('-y, --yes', 'do not ask for confirmation')
  .action((opts: { runtime?: 'codex' | 'claude-code' | 'hermes'; yes?: boolean }) =>
    withClient(async (client) => {
      const runtime = opts.runtime ?? suggestedRuntime(await client.call('setup.status'));
      if (!['codex', 'claude-code', 'hermes'].includes(runtime)) fail('unknown runtime');
      const consent =
        `Prepare ${runtime}, install or start the isolated environment and initialize or unlock credential storage? ` +
        'Available local Codex and Claude Code logins connect automatically. Existing keys are kept; no model is called. Back up ~/.config/anchi/vault.key.';
      if (!opts.yes && (await ask(`${consent} [y/N] `)).toLowerCase() !== 'y') fail('cancelled');
      const off = client.on('setup', ({ line }) => console.log(sanitizeLine(line)));
      try {
        const status = await client.call('setup.prepare', { runtime, confirm: true });
        console.log(
          runtimeReady(status, runtime)
            ? `${runtime} connected. Review your starter in anchi.`
            : `Environment ready. Sign in to ${runtime} on this computer or connect it in anchi.`,
        );
      } finally {
        off();
      }
    }),
  );

setup
  .command('status')
  .description('Guest, vault, runtimes, connectors and services at a glance')
  .option('--json', 'the full status as JSON')
  .action((opts: { json?: boolean }) =>
    withClient(async (client) => {
      const s = await client.call('setup.status');
      if (opts.json) return console.log(jsonOut(s));
      const lines = [
        `${s.placement === 'host' ? 'Services' : 'Guest'}: ${s.vm} · vault: ${
          s.vaultUnlocked ? 'unlocked' : s.vaultKeyPresent === false ? 'no key yet' : 'locked'
        } · base image: ${s.installed ? 'built' : 'not built'}`,
        s.error ? `Could not ask the guest: ${s.error}` : '',
        s.host?.missing.length
          ? `Missing on this computer: ${s.host.missing.join(', ')} — ${s.host.installHint}`
          : '',
        s.guestOutdated === undefined
          ? ''
          : s.guestOutdated
            ? `Components: installed by Anchi ${s.guestVersion ?? 'an older release'}; this is ${s.appVersion} — run anchi setup install`
            : `Components: Anchi ${s.guestVersion ?? s.appVersion}`,
        `Codex: ${
          s.codex.connected
            ? `connected${s.codex.expiresAt ? `, valid until ${new Date(s.codex.expiresAt).toLocaleString()}` : ''}`
            : 'not connected'
        }`,
        `Claude Code: ${
          s.claude?.connected && !runtimeReady(s, 'claude-code')
            ? 'login expired; open Claude Code on this computer to refresh it'
            : s.claude?.connected
              ? `connected (${s.claude.kind === 'api_key' ? 'API key' : 'subscription token'})`
              : 'not connected'
        }`,
        `Hermes: ${s.hermes?.connected ? `${s.hermes.baseUrl} · ${s.hermes.model}` : 'not set up'}`,
        ...(s.hostLogins
          ? Object.entries(s.hostLogins).map(
              ([name, login]) =>
                `Local ${name}: ${login.installed ? 'installed' : 'CLI not found'} · login ${login.state}`,
            )
          : []),
        `Connectors: ${s.connectors.map((c) => `${c.id} ${c.connected ? '●' : '○'}`).join('  ')}`,
        `Services: ${(s.services ?? [])
          .map(
            (c) =>
              `${c.id} ${c.connected ? '●' : c.reauthRequired ? '! sign in again' : '○'} (writes ${c.mode})`,
          )
          .join('  ')}`,
        `Google client: ${s.googleClientSource ?? (s.googleClient ? 'yes' : 'none')}`,
      ];
      for (const line of lines) if (line) console.log(sanitizeLine(line));
    }),
  );

setup
  .command('codex')
  .description(
    'Import the Codex login from ~/.codex/auth.json into the vault, or sign in to ChatGPT without the Codex CLI (--sign-in)',
  )
  .option('-y, --yes', 'do not ask for confirmation')
  .option(
    '--sign-in',
    'sign in in any browser with a one-time code; Anchi keeps the login refreshed',
  )
  .action((opts: { yes?: boolean; signIn?: boolean }) =>
    withClient(async (client) => {
      if (opts.signIn) {
        // Subscribe first: the notification may come as soon as the user is quick.
        const ended = new Promise<Notifications['codexSignIn']>((resolve) => {
          const off = client.on('codexSignIn', (n) => {
            off();
            resolve(n);
          });
        });
        const { verificationUrl, userCode } = await client.call('setup.codexSignIn');
        console.log(
          `Open ${sanitizeLine(verificationUrl)} in a browser, sign in to ChatGPT and enter the code ${sanitizeLine(userCode)}`,
        );
        console.log('Waiting for the sign-in (the code expires in 15 minutes; Ctrl+C cancels)…');
        const cancel = () =>
          void client.call('setup.codexSignInCancel').finally(() => process.exit(130));
        process.once('SIGINT', cancel);
        const end = await ended;
        process.off('SIGINT', cancel);
        if (end.state === 'failed') fail(sanitizeLine(end.message ?? 'the sign-in did not finish'));
        return console.log(
          end.imported
            ? 'Codex connected; Anchi keeps the login refreshed'
            : 'Signed in; Codex is connected once the environment is prepared',
        );
      }
      if (!opts.yes) {
        const answer = await ask(
          'Read the access token and account id from ~/.codex/auth.json and store them in the vault? [y/N] ',
        );
        if (answer.toLowerCase() !== 'y') fail('cancelled');
      }
      const s = await client.call('setup.importCodex');
      console.log(
        s.expiresAt
          ? `Codex connected; token valid until ${new Date(s.expiresAt).toLocaleString()}`
          : 'Codex connected',
      );
    }),
  );

/** Runs a setup step in the daemon and prints its output as it arrives. */
function runSetup(action: SetupAction, yes: boolean, consent: string) {
  return withClient(async (client) => {
    if (!yes && (await ask(`${consent} [y/N] `)).toLowerCase() !== 'y') fail('cancelled');
    const off = client.on('setup', (n) => {
      if (n.action === action) console.log(sanitizeLine(n.line));
    });
    const s = await client.call('setup.run', { action });
    off();
    console.log(
      `guest ${s.vm} · vault ${s.vaultUnlocked ? 'unlocked' : 'locked'} · base image ${s.installed ? 'built' : 'not built'}`,
    );
  });
}

setup
  .command('claude')
  .description(
    'Store a `claude setup-token` token or an Anthropic API key in the vault, or sign in to Claude in a browser (--sign-in)',
  )
  .option('--sign-in', 'sign in in a browser; Anchi creates and stores a one-year token')
  .action((opts: { signIn?: boolean }) =>
    withClient(async (client) => {
      if (opts.signIn) {
        const ended = new Promise<Notifications['claudeSignIn']>((resolve) => {
          const off = client.on('claudeSignIn', (n) => {
            off();
            resolve(n);
          });
        });
        const { url, codeRequired } = await client.call('setup.claudeSignIn');
        console.log(`Open this page in a browser and sign in to Claude:\n${sanitizeLine(url)}`);
        const cancel = () =>
          void client.call('setup.claudeSignInCancel').finally(() => process.exit(130));
        process.once('SIGINT', cancel);
        if (codeRequired) {
          // The page shows a code once the sign-in is done; the server's Claude Code needs it.
          const code = await ask('Code the page shows: ');
          await client.call('setup.claudeSignInCode', { code });
        } else {
          console.log('Waiting for the sign-in (Ctrl+C cancels)…');
        }
        const end = await ended;
        process.off('SIGINT', cancel);
        if (end.state === 'failed') fail(sanitizeLine(end.message ?? 'the sign-in did not finish'));
        return console.log('Claude Code connected (subscription token, valid for a year)');
      }
      const token = process.stdin.isTTY
        ? await askSecret('Claude Code token (from `claude setup-token`) or API key: ')
        : await readStdin();
      const s = await client.call('setup.importClaude', { token });
      console.log(
        `Claude Code connected (${s.kind === 'api_key' ? 'API key' : 'subscription token'})`,
      );
    }),
  );

setup
  .command('hermes')
  .description("Store Hermes's OpenAI-compatible endpoint, API key and default model in the vault")
  .requiredOption('--base-url <url>', 'e.g. https://openrouter.ai/api/v1')
  .requiredOption('--model <model>', 'the default model, e.g. nousresearch/hermes-4-405b')
  .action((opts: { baseUrl: string; model: string }) =>
    withClient(async (client) => {
      const apiKey = process.stdin.isTTY
        ? await askSecret('API key for that endpoint: ')
        : await readStdin();
      const s = await client.call('setup.importHermes', {
        baseUrl: opts.baseUrl,
        apiKey,
        model: opts.model,
      });
      console.log(
        `Hermes endpoint stored: ${sanitizeLine(s.baseUrl ?? '')} · ${sanitizeLine(s.model ?? '')}`,
      );
    }),
  );

setup
  .command('start')
  .description("Start the guest's services (host placement: the proxy and the vault)")
  .action(() => runSetup('vm-start', true, ''));

setup
  .command('install')
  .description('Install or update the services on a remote server and build the base image')
  .option('-y, --yes', 'do not ask for confirmation')
  .action((opts: { yes?: boolean }) =>
    runSetup(
      'install',
      Boolean(opts.yes),
      'Install or update the trusted services and the agent team on this server, and build the base image (several minutes)?',
    ),
  );

setup
  .command('vault <action>')
  .description('init or unlock the vault with the key in ~/.config/anchi/vault.key')
  .action((action: string) => {
    if (action !== 'init' && action !== 'unlock') fail('vault action must be init or unlock');
    return runSetup(action === 'init' ? 'vault-init' : 'vault-unlock', true, '');
  });

setup
  .command('connector <id>')
  .description(
    'Connect github, aws, linear, posthog, sentry, firecrawl, figma or discord (secrets are read without echo)',
  )
  .option('--from-gh', 'github: import the token the gh CLI is logged in with')
  .option('--profile <name>', 'aws: use a host profile (SSO); the daemon keeps it refreshed')
  .option('-y, --yes', 'do not ask for confirmation')
  .action((id: string, opts: { fromGh?: boolean; profile?: string; yes?: boolean }) =>
    withClient(async (client) => {
      if (opts.fromGh) {
        if (id !== 'github') fail('--from-gh applies to github');
        const consent =
          'Read the token of the gh CLI (`gh auth token`) and store it in the vault? ' +
          'It carries all the scopes of your gh login; a fine-grained token is narrower.';
        if (!opts.yes && (await ask(`${consent} [y/N] `)).toLowerCase() !== 'y') fail('cancelled');
        const status = await client.call('connectors.importGh');
        return console.log(`github connected (${sanitizeLine(status.account ?? '?')})`);
      }
      if (opts.profile) {
        if (id !== 'aws') fail('--profile applies to aws');
        const status = await client.call('connectors.awsProfile', { profile: opts.profile });
        return console.log(
          `aws connected (${sanitizeLine(status.account ?? '?')}) through profile ${sanitizeLine(opts.profile)}; refreshed before expiry`,
        );
      }
      let secret: ConnectorSecret;
      if (TOKEN_CONNECTOR_IDS.includes(id as TokenConnectorId)) {
        // Tokens may also come on stdin for scripts: `anchi setup connector github < token-file`.
        const token = process.stdin.isTTY ? await askSecret(`${id} token: `) : await readStdin();
        secret = { id: id as TokenConnectorId, token };
      } else if (id === 'aws' && !process.stdin.isTTY) {
        // Scripts: {"accessKeyId", "secretAccessKey", "region", "sessionToken"?} on stdin.
        const v = JSON.parse(await readStdin()) as Record<string, string>;
        secret = {
          id: 'aws',
          accessKeyId: v.accessKeyId ?? '',
          secretAccessKey: v.secretAccessKey ?? '',
          region: v.region ?? '',
          ...(v.sessionToken ? { sessionToken: v.sessionToken } : {}),
        };
      } else if (id === 'aws') {
        secret = {
          id: 'aws',
          accessKeyId: await ask('Access key id (dedicated principal): '),
          secretAccessKey: await askSecret('Secret access key: '),
          region: await ask('Region: '),
        };
        const session = await askSecret('Session token (Enter to skip): ');
        if (session) secret.sessionToken = session;
      } else {
        fail(`connector must be one of aws, ${TOKEN_CONNECTOR_IDS.join(', ')}`);
      }
      const status = await client.call('connectors.set', secret);
      console.log(
        `${status.id} connected${status.account ? ` (${sanitizeLine(status.account)})` : ''}`,
      );
    }),
  );

const SERVICE_IDS = ['gmail', 'drive', 'notion', 'slack', 'x', 'reddit'] as const;
type ServiceId = (typeof SERVICE_IDS)[number];
const isService = (id: string): id is ServiceId => (SERVICE_IDS as readonly string[]).includes(id);

setup
  .command('disconnect <id>')
  .description(
    'Remove a connector or service credential from the vault (Google accounts are revoked too)',
  )
  .option('--account <name>', 'gmail or drive: the account to disconnect (default: default)')
  .action(async (id: string, opts: { account?: string }) => {
    if (opts.account && id !== 'gmail' && id !== 'drive')
      fail('--account applies to gmail and drive');
    await withClient((client) =>
      isService(id)
        ? client.call('services.disconnect', { id, account: opts.account })
        : client.call('connectors.remove', { id: id as ConnectorId }),
    );
    console.log(
      `${sanitizeLine(id)}${opts.account ? ` (${sanitizeLine(opts.account)})` : ''} disconnected`,
    );
  });

setup
  .command('service <id>')
  .description(
    'Connect gmail, drive, x or reddit (browser sign-in), or notion or slack (token, without echo)',
  )
  .option(
    '--account <name>',
    'gmail or drive: name this Google account (e.g. work) to connect more than one; agents pick it with accounts: { gmail: work }',
  )
  .action((id: string, opts: { account?: string }) =>
    withClient(async (client) => {
      if (!isService(id)) fail('service must be gmail, drive, notion, slack, x or reddit');
      if (id === 'reddit') {
        if (opts.account) fail('--account applies to gmail and drive');
        const status = await client.call('setup.status');
        if (!status.redditClient) {
          if (!process.stdin.isTTY)
            fail(
              'Configure Reddit first: anchi setup reddit-client <client-id> <developer-username>',
            );
          console.log(
            'Reddit requires approved Data API access and an installed app. Callback: http://127.0.0.1:48174/callback',
          );
          await client.call('services.redditClient', {
            clientId: (await ask('Reddit installed app Client ID: ')).trim(),
            developerUsername: (await ask('App developer Reddit username (without u/): ')).trim(),
          });
        }
      }
      if (id === 'x') {
        if (opts.account) fail('--account applies to gmail and drive');
        const status = await client.call('setup.status');
        if (!status.xClient) {
          if (!process.stdin.isTTY)
            fail('Configure your X native app first: anchi setup x-client <client-id>');
          console.log('X native app callback URL: http://127.0.0.1:48173/callback');
          console.log(
            'API usage is billed by X; configure a spending limit in the X Developer Console.',
          );
          await client.call('services.xClient', {
            clientId: (await ask('X native app Client ID: ')).trim(),
          });
        }
      }
      if (id === 'notion' || id === 'slack') {
        if (opts.account) fail('--account applies to gmail and drive');
        const token = process.stdin.isTTY ? await askSecret(`${id} token: `) : await readStdin();
        await client.call('services.setToken', { id, token });
        return console.log(`${id} connected`);
      }
      const account = opts.account ?? 'default';
      const done = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        client.on(
          'oauth',
          (r) => r.id === id && (r.account ?? 'default') === account && resolve(r),
        );
      });
      const { url } =
        id === 'x'
          ? await client.call('services.xLogin')
          : id === 'reddit'
            ? await client.call('services.redditLogin')
            : await client.call('services.googleLogin', { id, account: opts.account });
      console.log(
        `Sign in to ${id === 'x' ? 'X' : id === 'reddit' ? 'Reddit' : 'Google'} in your browser. If it did not open:\n${url}`,
      );
      const r = await done;
      if (!r.ok) fail(r.error ?? 'sign-in failed');
      console.log(`${id} connected${opts.account ? ` (account ${opts.account})` : ''}`);
    }),
  );

setup
  .command('reddit-client <client-id> <developer-username>')
  .description(
    'Store an approved Reddit installed app client; callback http://127.0.0.1:48174/callback',
  )
  .action((clientId: string, developerUsername: string) =>
    withClient(async (client) => {
      await client.call('services.redditClient', { clientId, developerUsername });
      console.log('Reddit client stored. Run anchi setup service reddit to sign in.');
    }),
  );

setup
  .command('x-client <client-id>')
  .description('Store an X native app Client ID; register http://127.0.0.1:48173/callback in X')
  .action((clientId: string) =>
    withClient(async (client) => {
      await client.call('services.xClient', { clientId });
      console.log('X client stored. Run anchi setup service x to sign in.');
    }),
  );

setup
  .command('google-client [path]')
  .description(
    'Store your own Google Cloud Desktop app OAuth client JSON (Gmail and Drive); it overrides the built-in client',
  )
  .option('--remove', 'remove your client and use the built-in one, when Anchi ships one')
  .action((path: string | undefined, opts: { remove?: boolean }) =>
    withClient(async (client) => {
      if (opts.remove) {
        if (path) fail('--remove takes no path');
        await client.call('services.removeGoogleClient');
        const s = await client.call('setup.status');
        return console.log(
          s.googleClientSource === 'builtin'
            ? 'Your Google client is removed; the built-in client applies'
            : 'Your Google client is removed; there is no built-in client, so Gmail and Drive need one again',
        );
      }
      if (!path) fail('usage: setup google-client <path> | --remove');
      if (statSync(path).size > 16_384) fail('that file is too large for a client JSON');
      await client.call('services.googleClient', { json: readFileSync(path, 'utf8') });
      console.log('Google client stored');
    }),
  );

setup
  .command('service-mode <id> <mode>')
  .description('Writes of a service: auto, or ask (X and Reddit ask until set to auto)')
  .action((id: string, mode: string) =>
    withClient(async (client) => {
      if (!isService(id) || (mode !== 'auto' && mode !== 'ask'))
        fail('usage: service-mode <gmail|drive|notion|slack|x|reddit> <auto|ask>');
      await client.call('services.setMode', { id, mode });
      console.log(`${id} writes: ${mode}`);
      if (mode === 'auto' && (id === 'x' || id === 'reddit')) {
        console.log(styleText('yellow', `Warning: ${autoPublishWarning(id)}`));
      }
    }),
  );

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) fail('no secret on stdin: run this in a terminal to be prompted, or redirect a file');
  return text;
}

const host = program
  .command('host')
  .description(
    'The host placement: Anchi without a VM, for your own claude and codex sessions (ANCHI_GUEST=host)',
  );

function printHostStatus(s: HostStatus) {
  const lines = [
    `installed: ${s.installed ? 'yes' : 'no (anchi setup install)'} · services: ${s.running ? 'running' : 'stopped'} · settings: ${s.enabled ? 'written' : 'not written'}`,
    `proxy port: ${s.port} · connectors: ${s.connectors.join(', ') || 'none'} · ask: ${s.ask.join(', ') || 'none'}`,
    `shims: ${s.shimDir}${s.shimOnPath ? '' : ' (put it first on PATH: export PATH="' + s.shimDir + ':$PATH")'}`,
    `Claude Code: ${s.claude.file}${s.claude.managed ? ' (managed)' : ''}${s.claude.excludedCommands.length ? ` · excludedCommands run outside the sandbox: ${s.claude.excludedCommands.join(', ')}` : ''}`,
    `Codex: ${s.codex.file}${s.codex.managed ? ' (managed)' : ''}`,
    `trust bundle: ${s.caBundle}`,
    s.missing.length ? `missing on this computer: ${s.missing.join(', ')}` : '',
  ];
  for (const line of lines) if (line) console.log(line);
}

host
  .command('status')
  .description('Whether the host placement is installed, running and written into the runtimes')
  .option('--json', 'the full status as JSON')
  .action((opts: { json?: boolean }) =>
    withClient(async (client) => {
      const s = await client.call('host.status');
      if (opts.json) return console.log(jsonOut(s));
      printHostStatus(s);
    }),
  );

host
  .command('enable')
  .description(
    "Write Claude Code's and Codex's sandbox and trust settings and the shims (undo: anchi host disable)",
  )
  .option('-y, --yes', 'skip the confirmation')
  .action((opts: { yes?: boolean }) =>
    withClient(async (client) => {
      const before = await client.call('host.status');
      const consent =
        `Write sandbox settings into ${before.claude.file} and ${before.codex.file}, and shims into ${before.shimDir}? ` +
        'Your own sandbox settings are refused rather than merged. Sessions then reach the network through Anchi on port ' +
        `${before.port} with placeholders instead of credentials; see docs/HOST_PLACEMENT.md.`;
      if (!opts.yes && (await ask(`${consent} [y/N] `)).toLowerCase() !== 'y') fail('cancelled');
      const s = await client.call('host.enable');
      printHostStatus(s);
      if (!s.shimOnPath)
        console.log(`Add the shims first on PATH in your shell: export PATH="${s.shimDir}:$PATH"`);
    }),
  );

host
  .command('disable')
  .description('Restore the runtime settings Anchi changed and remove the shims')
  .action(() =>
    withClient(async (client) => {
      printHostStatus(await client.call('host.disable'));
    }),
  );

const daemon = program.command('daemon').description('Manage the background daemon');
daemon
  .command('start')
  .description('Start the daemon in the background if it is not running')
  .action(async () => {
    (await connect().catch((e: Error) => fail(e.message))).close();
    console.log('daemon running');
  });
daemon
  .command('stop')
  .description('Stop the daemon; its cells are scanned and closed, running turns end')
  .action(async () => {
    const client = await connectIfRunning();
    if (!client) return console.log('daemon not running');
    await client.call('daemon.shutdown');
    client.close();
    // The daemon accepts the request before it has saved sandbox homes and exited. Only a
    // missing socket proves it gone; an SSH or network failure leaves that open.
    const isUp = async () => {
      if (server.kind === 'local') {
        const c = await connectIfListening(layout);
        c?.close();
        return c !== undefined;
      }
      try {
        (await connectRemote(server, () => {}, 15_000)).close();
        return true;
      } catch (err) {
        if (daemonNotRunning(err)) return false;
        throw err;
      }
    };
    const { gone, error } = await waitUntilGone(isUp, 60_000);
    if (!gone) {
      fail(
        'daemon was asked to stop but is not confirmed gone after 60 seconds' +
          (error ? ` (${error.message})` : '') +
          '; see: anchi daemon status',
      );
    }
    console.log('daemon stopped');
  });
daemon
  .command('status')
  .description(
    'Whether the daemon runs, with its pid, home, start time, clients and cells, as JSON',
  )
  .action(async () => {
    const client = await connectIfRunning();
    if (!client) return console.log('daemon not running');
    console.log(jsonOut(await client.call('daemon.status')));
    client.close();
  });
daemon
  .command('install')
  .description('Run the daemon at login (launchd on macOS, a systemd user unit on Linux)')
  .action(() => {
    localOnly('daemon install');
    console.log(`installed ${installAutostart(layout)}`);
  });
daemon
  .command('uninstall')
  .description('Stop running the daemon at login')
  .action(() => {
    localOnly('daemon uninstall');
    console.log(uninstallAutostart() ? 'uninstalled' : 'not installed');
  });

// For scripts/gen-skill-cli.py: every command's help, as `--help` prints it, in one run.
program
  .command('help-tree', { hidden: true })
  .description('Print the help of every command as JSON')
  .action(() => {
    const out: { path: string[]; help: string }[] = [];
    const walk = (cmd: Command, path: string[]) => {
      out.push({ path, help: cmd.helpInformation() });
      for (const sub of cmd.commands) {
        if ((sub as Command & { _hidden?: boolean })._hidden) continue;
        walk(sub, [...path, sub.name()]);
      }
    };
    walk(program, []);
    console.log(JSON.stringify(out));
  });

await program.parseAsync();
