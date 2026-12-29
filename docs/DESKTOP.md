# Desktop app

The desktop app is a window on the daemon of this computer. The CLI uses the same daemon interfaces. Agents are listed like contacts. Each agent has one conversation: it shows one task at a time, a message continues that task in its session, and **Start a new task** begins another with a session of its own. It runs on macOS and Linux, not on Windows, which has no daemon.

## Install

The installer adds the desktop app with `--desktop`:

```bash
curl -fsSL https://anchi.elseward.xyz/install.sh | sh -s -- --desktop
```

It installs the CLI as usual, then the app of the same release, after checking its SHA-256 like the CLI's archive:

- **macOS:** `~/Applications/Anchi.app` (`ANCHI_DESKTOP_DIR` picks another folder). An existing `Anchi.app` there is replaced only if its bundle id is `dev.anchi.desktop`.
- **Linux:** the app goes into the release's version directory, `~/.local/share/anchi/current/desktop`, so it always matches the CLI. The installer adds the launcher `anchi-desktop` beside `anchi`, and Anchi to the applications menu (`~/.local/share/applications/anchi.desktop`).

`anchi update` then updates the app with the CLI. The app is also a release asset of its own, `anchi-desktop-darwin-arm64.tar.gz` or `anchi-desktop-linux-x64.tar.gz`, with a `.sha256`.

The desktop checks GitHub's latest stable release at startup and every six hours, comparing it
with the version built into the desktop app. A newer version is listed under **Needs you** with **What's new**, **Copy
command** (`anchi update`) and **Remind me tomorrow**. The last one postpones that release for
24 hours, including across restarts; a newer release can still be announced. Network failures
and API rate limits stay silent and retry on the next check. The request sends no agent,
task or account data. The notice does not download or install anything automatically.

Run the copied command in Terminal. After tasks finish, restart Anchi and follow the release
notes for daemon and guest upgrades. From a source checkout, update and rebuild the checkout
instead of using the installer-only `anchi update`.

### Upgrade from the app

**Settings → About & updates** shows the version of the background service (the daemon). When the
latest release is newer and Anchi was installed with the public installer, it has **Upgrade to
<version>**:

1. The app refuses while a task cell or sandbox runs or a task is running or queued, and says so;
   nothing is changed.
2. A system dialog names the version change. **Upgrade** continues.
3. The app checks for tasks again, then runs `anchi update` (the CLI and an installed desktop app),
   `anchi daemon stop`, and `anchi daemon install` again only if login startup was installed. It
   starts the new daemon when it reconnects, then offers to reopen itself.
4. If the parts Anchi runs beside the daemon are of the old version, it updates them with
   `setup.prepare`. The page says **Upgrading…** until it finishes.

The upgrade installs the latest release, checked with its SHA-256 as `anchi update` does.
Agents, task history and credentials are kept. Anchi running from a source checkout
(`scripts/anchi`) gets a note instead of the button: upgrade the checkout with `git pull`. Daemons
of 0.4.4 and earlier do not report their version, so the app offers no upgrade for them; update
them once by hand.

The app is not signed by a publisher, as the CLI is not; the checksums protect against corruption, not tampering. On macOS a file downloaded by the installer opens as is. An `Anchi.app` downloaded with a browser is quarantined, and macOS refuses to open it: open System Settings → Privacy & Security and choose Open Anyway, or remove the quarantine with `xattr -dr com.apple.quarantine Anchi.app`. On Apple silicon it is signed ad hoc, which only lets it run.

Opened from the Finder, the Dock or a desktop menu, an app gets a minimal `PATH`. The packaged app therefore asks the login shell for its `PATH` at start (`$SHELL -ilc`, for at most five seconds) and adds the installer's directories (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`). It starts the daemon with the `anchi` found there.

### Linux sandbox

Electron isolates its renderer with user namespaces. Ubuntu 23.10 and later allow them only to programs an AppArmor profile permits (`/proc/sys/kernel/apparmor_restrict_unprivileged_userns` is `1`), and the installer says so. Without a profile, the app exits at start. This profile permits every installed version (not yet tried on Ubuntu):

```bash
sudo tee /etc/apparmor.d/anchi-desktop >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile anchi-desktop @{HOME}/.local/share/anchi/versions/*/app/desktop/anchi-desktop flags=(unconfined) {
  userns,
  include if exists <local/anchi-desktop>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/anchi-desktop
```

Do not start it with `--no-sandbox`: the renderer shows agent text.

## From a source checkout

After `pnpm --dir anchi install`:

```bash
scripts/anchi-desktop
```

The script bundles `anchi/packages/desktop` with esbuild and starts Electron. On first use, it also fetches the Electron binary for the platform. It starts the daemon through `scripts/anchi daemon start` when none is running. Set `ANCHI_CLI` to use another CLI.

One sidebar holds **Needs you**, **New agent**, the agents, Usage and Settings, in every view except Getting started. Its line above Usage says **Protected** with the number of agents, **Vault locked** or **Services stopped** when agents cannot work, or **Not connected** (these open Needs you). Each row shows the agent's name (its `@id` when it has no other name) and its state or latest task title in one line, cut with an ellipsis and shown in full on hover; the line's rule is amber while an approval waits and red after an error. While the daemon is not connected, the views show a checklist (background service, Anchi’s services, vault, agents) with **Try again**. The app keeps its window state in its own profile: `~/Library/Application Support/Anchi Desktop` on macOS, `~/.config/Anchi Desktop` on Linux. macOS takes an app's name in the menu bar, the Dock and Activity Monitor from its bundle, so on macOS `build.mjs` keeps a copy of Electron.app as `dist/Anchi.app` (name, bundle id `dev.anchi.desktop`, executable and icon changed, signed ad hoc) and `scripts/anchi-desktop` starts that. The copy is made again only when Electron or the icon changes.

## Getting started

The window opens Getting started until its guide is finished or skipped, unless there already is an agent with a finished task (stopped services or a locked vault are then listed in Needs you instead). **Settings → About & updates → Open the guide** opens it again. The guide has what Anchi protects on the left and three steps on the right, each available once the one before it is done:

1. **Start Anchi’s services**, on this computer, or **Set up the secure room**, on a server: lists missing host tools with the command that installs them; otherwise **Set up** runs `setup.prepare`, which the guide starts by itself on a machine that is not set up yet (the system dialog still asks, and declining it leaves the button), for the suggested runtime (install the secure room's services and the runtime image on a remote server, start the services on this computer, unlock the vault). A system dialog asks first and says to back up the vault key. The last line of its output shows while it runs; **Show details** shows more. If it stops, the step says why and offers **Try again**, which continues from what already finished. While it runs, the second step already offers **Sign in with ChatGPT**: the daemon keeps that login and imports it into the vault once the vault exists.
2. **Sign in to an AI account:** on this computer, first offers to turn [task sandboxes](HOST_PLACEMENT.md#agents-in-task-sandboxes) on if they are off, since it takes no sign-in without them, and says what is missing if none can be made; then the account cards of Settings → AI accounts. For ChatGPT (Codex), **Sign in with ChatGPT** opens the sign-in page in your browser and shows a one-time code to enter there; the daemon keeps that login and refreshes it, with no Codex CLI to install. For Claude (Claude Code), **Sign in with Claude** opens Claude's sign-in page; it finishes by itself, or you paste the code the page shows into the card. Anchi then stores a one-year subscription token; **Paste a token or API key** is the manual alternative. **Import Codex login** instead imports the login of the `codex` command on this computer; when it has none, the card says to run `codex login`.
3. **Meet your first agent:** creates `@lead`, a [conductor](ROLES.md) of the shipped roles without connectors of its own, on this computer, after a system dialog that names what each role may do, and `@assistant` (no connectors) on a server on the suggested runtime, then offers three starter tasks; choosing one opens the agent's conversation.

Skip for now leaves the guide until it is opened again.

## What it does

Your agents are always listed. The task agents that a conductor makes from [roles](ROLES.md) are listed by task, only while they work, under **Local tasks** or **Cloud tasks** after where their sandbox runs, each with the agent and the job it belongs to; click one to open that task. Those that need you come first: a sandbox that could not be removed (red; a cloud one is billed until it is gone, so it stays listed after its task has ended), then a write that waits for your approval. **Show all** also lists roles at rest, with their earlier tasks.

A working agent's avatar has a small, pale green dot orbiting it every 2.8 seconds, with no
ring or glow. Adjacent rows start at different positions to keep a busy team visually quiet.
The dot stops when work finishes or the daemon is away; waiting approvals, queued work
and errors keep their own status dots and text. The system's reduced-motion preference keeps
the working dot stationary.

| Area | What you can do |
|---|---|
| Agents | Pick an agent. Its header shows the AI account it thinks with, and its connections. **Chat** shows one task as a conversation: what was asked, the folded tool calls, what the agent said, the tasks it handed off, and a held write as an approval card. The box under it replies to that task in its session once its turn has ended; while a turn runs it takes no reply. **Start a new task** switches the box to a new task with a new session, where nothing carries over; **Back to the current task** returns. A failed or cancelled task offers **Retry** (the same session) and **Start over** (a new task with the original request); a running one offers **Cancel**. A [role](ROLES.md) has the chats of its task agents only and **Role settings**, which opens it under Settings: conductors give it work. |
| Access and Advanced | Two tabs beside Chat edit one draft of the agent's settings. **Access** has the [roles](ROLES.md) it makes task agents from, with what each may do; its connections, each with whether its writes ask first, go out without asking or follow the default; the teammates it may hand work to, and the high-risk operations it may do without asking; **In plain words** beside them lists what the agent can and cannot reach, following the draft before it is saved. **Advanced** has its name and description, AI account, model, thinking effort, instructions (added to or replacing the template's), skills, whether its tasks' files are kept on this computer, its schedules (a preset or a cron expression and what to do each time) and checks for new GitHub or Linear issues, the websites it may reach (any public website, or only a list of hosts to add to and remove from) and deletion. With a daemon that cannot edit the host list yet, an agent that has one takes one more host at a time (**Allow this host…**, after a system dialog). Review changes shows the change to the agent file, with its errors and warnings; Apply writes it, and is refused if the file changed since the review. Settings only the agent file sets (template, image, sandbox, and with a daemon that cannot edit them yet, schedules and per-connection approvals) are shown read-only under Advanced. |
| History and task record | **History** lists the agent's tasks, newest first, with a search box (words in the title or the result, also searched in the daemon for tasks older than the newest 500) and filters for running, waiting-for-you and failed tasks; tasks started by a schedule or another agent carry a clock mark. The selected task shows its time, replies and tokens, the tasks it handed off, each a link, and its result, with **Open conversation**, Retry, Start over, Cancel task and **Delete…**. Deleting asks in a system dialog that names the task and how many tasks it delegated; a running task must be cancelled first. Above a conversation are the conductor that made the task, the tree of all tasks on the job, where its sandbox runs and whether its files are kept; when the sandbox was deleted, the reply box says that a reply goes on in an empty one. The tasks of a role or agent that was deleted can be read, not continued. In a conversation, **What it touched** opens the task's record from the egress proxy's audit log: the accounts used, the websites reached, what was refused, the credential scan and the number of cells. |
| New agent | Templates (on this computer a development lead and a ticket desk, which are conductors, and a researcher; on a remote server a researcher, an inbox assistant and a social drafter) fill in a request to the builder that you can edit before sending; the builder is one conversation and drafting uses a model call. **Blank agent** takes an id, an AI account and, on this computer, roles, and makes a starter with no model call: with roles, a conductor with general instructions. A proposal opens in a panel the app draws from the proposed file: what the agent could reach in plain words, its errors and warnings (one with a role's name, or with something that fails on this machine, is pointed out), and the file's diff under **View the agent file**. Create agent (or Apply) writes it, Discard drops it. |
| Needs you | One inbox. Held writes come first, oldest first, each with the connector and host, the operation, the reason, the origin chain, the full summary and a countdown, then Deny and Approve. Below them: a locked vault (**Unlock**), stopped services or a stopped or outdated secure room (**Start**, **Update**), an AWS login that has ended (**Copy command** copies the command that renews it), a Docker Sandboxes or instabox login that has ended, without which no task starts there (**Copy command**), a finished task whose cloud sandbox could not be removed and is still billed (**Open the task**), a daemon that does not answer (**Try again**), and a newer release (**Open About & updates**, or for the app alone **What's new**, **Copy command** and **Remind me tomorrow**). The sidebar counts all of them. A write left waiting is refused when its time runs out. The same approval card appears in the task's conversation. |
| Usage | Subscription windows per AI account, and token totals by agent, model, account or day over 24 hours, 7 or 30 days. |
| Settings | Seven sections. **AI accounts**: ChatGPT (Codex), Claude (Claude Code) and Other provider (Hermes), each Connected or Not set up, with browser sign-in, importing the `codex login` of this computer, a pasted token or API key, or a base URL, model and API key. **Connections**: proxy connectors and service connectors in one list, by name with the service's mark (bundled Simple Icons paths; AWS, Firecrawl and Slack show their initial). A token is typed in a dialog over the window (Escape, its close button or a click outside closes it) that says where the token comes from; GitHub also offers **Use the gh login** and AWS **Use an AWS profile**, each after a system dialog that says what agents get. Gmail, Drive, X and Reddit sign in through the browser; without the OAuth app their sign-in needs they link the guide as **Needs an OAuth app ↗** and offer **Add app** (Google's client JSON is chosen in a system file dialog and read by the app, not the window; X and Reddit take the app's Client ID, Reddit also the developer username). Services have **Allow** or **Ask first** for their writes. A service's Disconnect asks first in a system dialog that says whether the provider revokes the credential too; Gmail and Drive list each account on its own row, and an account or service whose remote revocation is still pending offers Revoke again. A connector that is not connected links its setup guide (**How to connect ↗**), a section of [Connectors](CONNECTORS.md), through `https://anchi.elseward.xyz/docs/connect/<name>`. On this computer, Hermes and the services other than Slack are left out unless they are connected, as [task sandboxes](HOST_PLACEMENT.md#agents-in-task-sandboxes) cannot use them. **Roles**: the kinds of [task agent](ROLES.md) conductors make. A role opens with its description, AI accounts (the first is the default) and a model for each, the most it may do per connection, and its instructions, which are written where they come from: the role's file, or a file of yours in `~/.anchi/roles`. **Review changes** shows the change to those files, and **Apply** writes it unless they changed since; a shipped role gets a file with only what differs. **New role** makes one of yours, empty or from a copy of another role's fields on this page; its name must not be that of a role or an agent, and no agent uses it until you tick it under **Access**. Its rules per repository, skills and other fields are shown read-only. **Skills**: added from a GitHub address (pinned to its current commit) or from a folder chosen in a system file dialog; Check for update shows the newer commit and the files it changes before Update installs it; Remove asks in a system dialog that names the agents still listing the skill. **Sandboxes**: whether tasks can run on this computer (Docker Sandboxes) and what to do if not, the cloud provider if you want one (instabox, billed to your account there), and where task agents run when their conductor does not choose. A change is written to `sandboxes` in `~/.anchi/settings.yaml` and holds for the next sandbox; turning a provider on, or sandboxes on for the first time, asks in a system dialog. **Security & recovery**: the vault and where its key is; the card **Anchi’s services** ([Host placement](HOST_PLACEMENT.md)) with **Enable for my sessions** and **Disable for my sessions**, which write or restore Claude Code's and Codex's sandbox settings after a system dialog that names the files; the background service with **Start when I log in**, which installs or removes the login item of `anchi daemon install` after a system dialog (removing it stops a daemon that login started); and **What agents reached**, the last seven days of `access.summary` per agent with the most requested hosts and the last refusals. **About & updates**: versions, the upgrade and the guide. |

The app connects when it opens and again by itself after the connection was lost.

The app does not:

- run single setup steps (`setup.run`); Check & repair runs the whole preparation;
- stop the daemon;
- import AWS access keys typed by hand (it connects AWS through a profile);

Use the CLI or the agent file for these.

To delete an agent, open its **Advanced → Delete agent…**, review the affected data, type its
exact id and choose **Continue to confirmation**. A native dialog names the agent
before deleting its configuration, task history (including delegated tasks), triggers, saved
files, sessions, skills and policy. Active tasks are cancelled. Audit logs are retained. The dialog remains open to report partial cleanup and offers another review
when cleanup must be retried. The built-in builder is protected.

The teammate picker under Access leaves out the agent itself and keeps recipients that are missing until you remove them.

## Boundaries

- **Main process:** the Electron main process holds one connection, to the daemon's local socket.
- **The window:** it is sandboxed, with context isolation, no Node integration, a content security policy that loads nothing from the network, no navigation and no new windows.
- **Calls from the window:** it reaches the main process through a narrow preload API. Native file pickers and confirmation dialogs pin the connection they were opened on; when it is replaced while the dialog is open, nothing is sent. Daemon methods outside `DESKTOP_METHODS` (`packages/desktop/src/main/bridge.ts`) are refused there, which includes single setup steps and daemon shutdown. Destructive methods are allowed only through a native confirmation that the main process builds from what the daemon reports, not from what the window sent: agent deletion (typed id) and task deletion (the dialog names the task and counts what it delegated).
- **Confirmations the window cannot give:** an agent settings change that gives the agent a new delegation recipient, a role or a new connector, that stops a connector's writes from asking, that adds a schedule or poll, or that lets it reach a new host or every public host again is confirmed in a system dialog from the main process, which compares the change with the agent's current settings. Cancel there, and the change never reaches the daemon. A change that lets a role do more with a connection, a new role with access, and a proposal that makes an agent the conductor of a role, are confirmed the same way, naming that access. Removing a skill, preparing the environment (`setup.prepare`), a new high-risk exemption, importing the gh CLI's GitHub login, connecting AWS through a profile, adding a host an agent may reach, turning on cloud sandboxes (billed to you) or sandboxes at all (which copies your Claude Code and Codex logins into the vault), and letting X or Reddit post without asking are confirmed the same way; the X and Reddit dialog says that agents would then post publicly under the account, also from triggered tasks reading untrusted content. The window adds skills only from `https://github.com/` addresses; a folder on this computer comes from a system file dialog the main process opens.
- **Locked vault:** after the services restart, the sidebar says **Vault locked**, Needs you lists it with **Unlock**, and Settings shows **Unlock the vault** in place of the AI account and connection cards; the credentials are still stored. Unlocking goes through `setup.prepare`, whose system dialog asks **Unlock the vault?** when that is all it does.
- **Agent text:**
  - It is sanitized: control characters, terminal escapes and bidirectional overrides are removed.
  - Its Markdown is drawn as React elements, never as HTML: headings, paragraphs, lists (nested, and numbered from their first number), tables with column alignment (a wide one scrolls sideways; columns past 30 are dropped), quotes, horizontal rules, fenced code, bold, italics, strikethrough, inline code and web links. Quotes and lists stop nesting eight levels deep.
  - A link opens the system browser only for an `http` or `https` address, and its address is shown as its tooltip.
- **Trusted panels:** builder proposals and approvals are drawn by the app from the daemon's records, under a dark band that agent text cannot produce. The plain-words lists (Access, and a proposal's review) are computed by the app from the agent's settings as the daemon reports them; agent text does not enter them.
- **Secrets:** a connector or service token typed in Settings goes to the main process and then to the daemon. From there it travels as the CLI's does: into the vault on stdin.

## Checks

```bash
pnpm --dir anchi exec vitest run packages/desktop
node anchi/packages/desktop/scripts/drive.mjs steps.json [profile-dir]   # after a build; see the script's header
```

Release packages (on the platform they are for, after `scripts/package-release.sh`):

```bash
node anchi/packages/desktop/scripts/package.mjs
python3 scripts/check-desktop-release.py artifacts/releases/anchi-<target>.tar.gz artifacts/releases/anchi-desktop-<target>.tar.gz
```

`package.mjs` writes `artifacts/releases/anchi-desktop-<target>.tar.gz`: on macOS a copy of `dist/Anchi.app` with the app code in `Contents/Resources/app` and the release version, signed ad hoc again; on Linux Electron's directory with the executable renamed `anchi-desktop`. `check-desktop-release.py` installs it with the public installer through a stand-in `curl`, checks refusals (another app's `Anchi.app` or `anchi-desktop`, a bad checksum) and `anchi update`, then opens the installed app with a minimal `PATH` and waits until it has started the daemon and connected. On Linux it needs `xvfb-run`; `.github/workflows/release.yml` runs it on both platforms.

`scripts/drive.mjs` starts the built app with a debugging port. It then clicks, types, evaluates and takes screenshots from a JSON list of steps, and prints the page's errors. It runs the app in a profile of its own, a new temporary one unless you name a directory, so it does not share storage with an open Anchi window. `ANCHI_DRIVE_APP=<executable>` drives a packaged app instead of the checkout's build. On a Linux machine without a display, run it under `xvfb-run`.

## Limits

- **Live checks:** the app was tried against a daemon on macOS and a daemon on Debian 13 under Xvfb. The release packages were installed, updated and opened on macOS and on Debian 13 under Xvfb; the AppArmor profile above was not tried on Ubuntu. Approvals were not tried live; they are covered by unit tests.
- **Session state:** new events arrive while the app runs. A reconnection reads agents, tasks and approvals again; transcripts load when their task opens. A builder proposal made while the app was closed does not appear in it: ask the builder to propose it again.
