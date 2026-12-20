# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot for chat requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository list and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- Repositories on github.com; GitHub Enterprise Server is not supported. The first configured repository is primary (legacy unqualified state and thread keys belong to it). To create a checkout per Ticket, keep a local clone of each repository from which the prepare command can add worktrees, selected by `$DSH_SUPERAGENT_GITHUB_REPOSITORY`. Install `git-lfs` if any repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create one GitHub user account for the agent and give it write access to every configured repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repositories (one `owner/name` per row; the first is primary) and agent CLI, for example `/home/me/.local/bin/gh-agent`. A legacy single `repository` value becomes the first row. Requests normally arrive through the agent account's notifications; the Source reads the account's notifications once, keeps only configured repositories and polls each configured repository's streams. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. The receive-all switches apply to every configured repository. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of its repository:

   ```sh
   case "$DSH_SUPERAGENT_GITHUB_REPOSITORY" in
     acme/widgets) clone=/home/me/src/widgets ;;
     acme/gadgets) clone=/home/me/src/gadgets ;;
     *) echo "No local clone for $DSH_SUPERAGENT_GITHUB_REPOSITORY" >&2; exit 1 ;;
   esac
   git -C "$clone" fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C "$clone" worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   `$DSH_SUPERAGENT_GITHUB_REPOSITORY` is the Ticket's repository: the origin Trigger's canonical repository, otherwise the primary repository. For Feishu-origin Tickets the default is primary unless the Executor reports a PR with an explicit `repository`.

   List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; `orchestratorSessionId`, the background dispatcher window; `frontSessionId`, the single human-facing conversation window (empty when unset); and `frontBackWarning`, a visible warning or `null` when a dispatcher id was refused because it named the front window. The old `masterId` alias is no longer returned |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |
| `POST tickets/<id>/note`, `POST tickets/<id>/answer` | Adds a structured note Input to an open Ticket (idempotent by the optional `command_id`; ended Tickets are refused with `not_open`) or answers the current Question, both through TaskService with a command audit row |
| `GET sessions/<id>/transcript?after=&limit=&full=1` | Panel-only read-only transcript of this Superagent's dispatcher Session or a Ticket worker Session. Only whitelisted fields are projected; the default page is a bounded, secret-redacted summary, and `full=1` is the explicit request for complete message/tool text. `after` is the raw event offset, `limit` defaults to 50 and is capped at 200; arbitrary/front-window ids are refused with `session_not_found`, absent logs with `transcript_not_found` (404), unreadable logs with `transcript_unreadable` (409), and malformed ids/queries with 400 |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repositories` as `[{"name": "owner/name"}, …]` (the first is primary; the deprecated single `repository` is still accepted and normalized into the first row) and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in every configured repository and each configured repository's default-branch CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing the repository list or CLI runs the corresponding setup check first, verifying push access to every configured repository. A failed check returns 400 with details in `setup` naming the failing repository. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repositories\": [{\"name\": \"acme/widgets\"}, {\"name\": \"acme/gadgets\"}], \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies every configured GitHub repository and the agent's push access (failing the whole setup and naming the repository when one fails), writes the worker shims and git configuration, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

The worker environment is an overlay carried by worker commands; on DeepSeek Harness 0.3.0-rc.3 and later it is not written into the shared host `process.env`:

- **Command shims** in `<stateDir>/worker-bin`, first on the worker's `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.
- **Worker Sessions**: worker Agents use the bundle's `dsh-superagent-worker` preset, whose shell is an isolated `ctx.shell` executor. Setup gets that executor through `ctx.agentPresets.serviceFor(agent, 'shell')` and wraps its `resolve(request)` method. While a tool call dispatched by a worker (or by a subagent below one) runs through DSH's `tools/execute` waterfall, the resolved `ShellExecSpec.env` carries the overlay; the environment is therefore baked into the execution spec before spawning, including background jobs promoted from that call. Subagents of workers run under DSH's `standard` preset by default; that preset's shared shell executor gets the same wrapper, but adds the overlay only inside a worker-descendant tool call. The host's own Sessions and unrelated DSH agents keep the operator's environment.
- **Antworks' own worker commands**: setup probes, the credential-configuration check, the Ticket directory check and the `prepare` command receive the overlay as the subprocess spawn environment.

On DSH versions without `agentPresets.serviceFor`, Setup falls back to applying the same overlay process-wide when the first worker Session is created, and restores the previous `process.env` values when the plugin stops. Those versions share the host environment for the lifetime of the runtime, as before.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

The overlay covers processes started through a worker's DSH shell tools and the antworks worker commands above. It is not an OS-level security boundary: a worker can still run a program by absolute path or clear its environment. Other DSH capabilities that spawn processes without the preset's shell executor (for example terminal sessions, MCP servers or other plugins) inherit the host environment minus the credential-shaped names DSH strips from every subprocess. `GH_TOKEN` and `GITHUB_TOKEN` are removed by that subprocess scrub in any case.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker preset moves shell commands to the background after 5 seconds. The router preset is read-only routing: no shell, job tools, or skills — only `read`/`read_image` from its preset plus its own `orchestrator_*` tools. A Session cannot load without its preset. Keep the `dsh-superagent-worker`, `dsh-superagent-researcher` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to every configured repository; the named repository failed setup |
| `The GitHub Source names no repository.` | Set at least one repository, `owner/name`, on the GitHub card; the first row is primary |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |

## Local: dispatcher window vs. human-facing front window (2026-12-17)

Two windows are kept apart:

- **Dispatcher window (`orchestratorSessionId`)** — the background orchestrator/main Session that receives notices, Evals and worker reports. By default superagent creates its own with an id like `orchestrator-<hash of stateDir>` and stores that id in `KV.runtime.masterId` (the stored key keeps its old name). You may name an existing window (DSH session id) as the dispatcher with profile `dsh-superagent` config `orchestratorSessionId: session-<your-window-id>`.
- **Front window (`frontSessionId`)** — the single human-facing conversation window. Set it with profile config `frontSessionId: session-<your-window-id>`; it is persisted in `KV.runtime.frontSessionId`, exposed by `GET state`, and keeps its own preset (e.g. `standard`): the plugin never adopts it as the orchestrator, never decorates it with the router prompt/tools, and never selects `dsh-superagent-router` for it. It does receive the conversation-window runtime tool policy (`installFrontPolicy` in `src/app/front-policy.ts`): one per-Agent deny mask hides every inherited tool outside `FRONT_ALLOWED_TOOLS` (installed for an existing front Agent at startup and for later front Agents on `agent/created`, refreshed on `tools/change` and turn start, released on stop). `FRONT_ALLOWED_TOOLS` now lives in `src/local/roles/matrix.ts` and includes `cua_run_code` plus the 8 `superagent_*` controls; there is no local CUA guard or prompt hiding on the front window — host CUA's own per-application `userQuestions` approval decides each call. Worker and router Sessions and their masks/guards are left untouched.

The old config key `masterSessionId`, the `DSH_SUPERAGENT_MASTER_SESSION_ID` environment variable and the `masterId` HTTP field were removed (P4b): the configuration loader rejects `masterSessionId` as an unused key and the runtime reads neither the alias nor the environment variable. Priority for the dispatcher: `orchestratorSessionId` config > stored `KV.runtime.masterId` > generated `orchestrator-<hash>`. Priority for the front window: `frontSessionId` config > stored `KV.runtime.frontSessionId` > empty. Empty values are ignored. Session ids must match `[A-Za-z0-9][A-Za-z0-9._:-]{0,200}`.

Misconfiguration protection:

- Setting `frontSessionId` equal to the configured `orchestratorSessionId` is rejected when the plugin configuration loads.
- If stored state names the front window as the dispatcher, runtime refuses it, keeps the generated dispatcher, and exposes the reason as `frontBackWarning` in `GET state` (and in the log).

What adoption does when the named session already exists:

- It keeps its **existing preset**, **title**, **model**, and **permission preset** — adoption does not rename it and does not elevate it to `danger-full-access`.
- It still decorates the session with the superagent orchestrator prompt and router tools (`restrict` to the router tool set, prompt sections, role tools).
- If the id is not an existing session, a new Session is created with the `dsh-superagent-router` preset and the usual title/permission setup.
- Pick a normal `standard` window so the router's allow-list tools exist in its preset; a stripped worker preset may lack some of them and is not a supported dispatcher target.

Equivalent runtime behavior is tested in `tests/master-session.spec.ts` (selection priority / adoption flag / front rejection / ignored environment variable), `tests/deployment.spec.ts` (config normalization, removed alias and rejection), `tests/http.spec.ts` (`GET state` fields), `tests/runtime.spec.ts` (dispatcher adoption, retained KV key, independent front window, refused collisions), and `tests/front-policy.spec.ts` (the front window's runtime tool whitelist and CUA guard).

## Background Sessions are hidden from the workspace browser (2026-12-17, DSH 0.3.0-rc.3)

The orchestrator and every worker Session are background machinery, not conversations for a person. On DSH 0.3.0-rc.3, a new one is created by `Sessions.ensure` through the lower-level `ctx.agents.create` with `meta.origin: 'side'`, the `dsh-superagent-router` or `dsh-superagent-worker` preset resolved and mounted in `setup`, the host's live default-model options, and a `Workspace.attachSession` call. DSH's workspace browser hides `side` Sessions unconditionally (`sessionVisible` in `@deepseek-ai/dsh-client-ui-workspace`), while generic routing still resolves and prompts them (`hasApiSessionSubagentOwner` rejects only `subagent`).

That path is taken only when the host exposes the rc.3 creation shape: `ctx.agents.create`, `agentPresets.resolve`/`mount`, and `workspace.attachSession`. On a host without it, `Sessions.ensure` keeps the previous ordinary `sessionController.create` path; those Sessions remain visible in the sidebar but work as before. The adapter lives in `src/app/sessions.ts` and is covered by `tests/session-origin.spec.ts`.

Existing Sessions are not migrated. `origin` is durable `SessionHeader` metadata fixed at creation, and DSH exposes no supported way to change it; the plugin never rewrites Session logs or headers and never archives or deletes them. An orchestrator or worker Session created before this change therefore keeps its ordinary (visible) origin and can still be resolved, prompted and continued. Only Sessions created after the upgrade are hidden; no automatic migration command exists. As an operator option, naming a **new, unused** Session id as the dispatcher (profile config `orchestratorSessionId`) makes the next start create that orchestrator hidden, while the old dispatcher Session stays in history as an ordinary Session. Workers are named `worker-<ticketId>`: workers of existing tickets stay visible, and workers of new tickets are hidden.

## Worker skills, role matrix and CUA (P4a, 2026-12-19)

- **dsh-doc 整树随包**：`local-skills/dsh-doc/` 是从本机桌面端 `0.3.0-rc.4` 的 `resources/app.asar` 逐字节取出的官方 `@deepseek-ai/dsh-agent-preset@0.3.0-rc.4` 技能目录：44 个文件、126,179 字节，保留 `SKILL.md`、`references/` 与 `templates/`。`local-skills.manifest.json` 固定 host/package 版本 `0.3.0-rc.4`、源 asar SHA-256、每个文件的 size+sha256、整树 `treeSha256=e6dff3a4f4b3eeb1b6a660bc9e29db5c3a99854eb63fb77b72334c745ff8ede9` 与唯一批准技能 `dsh-doc`。`package.json.files` 包含 `local-skills` 与该 manifest。
- **engineer 预设**：`skill-filesystem` 设 `includeDefaultRoots:false`，`customSkillDirs` 用 `baseUrl` 计算**当前这份安装副本**的 `local-skills` 绝对路径（不写死 `~/.dsh/profiles/...`；profile 副本与 plugins-src 副本各自解析自己的目录）。`tool-skill.excludedSkills` 只是二道黑名单/清理（新增 `dsh-upgrade-plugin`），不是 allowlist。真正的 allowlist 在 `src/local/roles/skills.ts`：`SkillPolicy` 校验 manifest 的版本、文件数/字节数、逐文件哈希、整树哈希与根目录白名单，并把共享 skills 注册表的 `snapshot`/`list`/`get` 在 worker scope 上过滤为仅 `dsh-doc`；任何缺失、修改、多出文件、额外/未批准技能目录、错误版本都会 fail-closed：worker 看不到任何技能、`skill` 工具被 workOnly 屏蔽、`skills` health 条目为 `error` 并记录日志。伪造的 project/user skill、其他 provider 的 runtime skill、`dsh-upgrade-plugin` 均不会出现在 engineer 或 worker 子代理的 catalog/调用中。
- **research 预设**：不挂 `skill-filesystem`/`tool-skill`，且 `SkillPolicy.allowedFor('research')` 恒为空（0 技能），即使默认根或运行时注册出现技能也不可见。
- **角色/CUA 单一来源**：`src/local/roles/matrix.ts` 定义 `ROLE_MATRIX`、前台 60 项个人白名单+`cua_run_code`+8 个 `superagent_*`、worker `WORK_TOOLS`、router `ROUTER_TOOLS` 和各角色 CUA 策略。前台、engineer/research worker、front 子代理、worker 子代理的 CUA 均由宿主按应用审批（不再有本地全禁/按家族 guard）；只有隐藏调度窗不提供 CUA（`forbidCua`/`hideCuaPrompt` 仅作用于它）。S7 的真实审批卡可达性仍需真机验证，本阶段仅源码/单测覆盖，不以本地禁用来替代。
- **todo_write 真机诊断（rc.4 宿主回归）**：读取本机真实持久化 worker `worker-4bbb8e37…`（22:09）与 `worker-6e0d…`（22:07）的 `request/header`：35 个工具、8 个旧技能、**没有 `todo_write`**；本地两份部署副本的 `lib/index.js` 与 `cordis.patch.yml` 哈希均与仓库 f05e17e 相同且静态含 `tool-todo`/`allowParallelInProgress:true`。进一步读出 rc.4 `dsh-tool-todo` 的 `apply` 在 `await ctx.sessionProjections.register(...)` 之后读取 `config.reminder.enabled`；其 raw apply 探针在缺少 `reminder` 时抛 `Cannot read properties of undefined (reading 'enabled')`（此时 `todo_write` 已注册但会随插件失败回滚），显式传 `{ enabled:false }` 时注册成功。修复：engineer 与 research 两个 preset 的 `tool-todo.config` 显式写 `reminder: {enabled: false}`。**未部署，真机 header 出现 `todo_write` 待下一次部署后复验（S8 真机门）**。
- **部署脚本**：`scripts/deploy-local.mjs` 在 `collectManifest` 阶段（任何写入/备份前）调用 `verifyLocalSkills` 严格校验 `local-skills.manifest.json`；缺失/多出/修改/版本不符直接非零退出且不写目标，manifest 随白名单同步；`--write-skills-manifest` 仅在升级维护时从 `local-skills/` 重新生成固定 manifest。`local-skills.manifest.json` 已加入 `MANAGED_TOP_FILES` 与三处 sha256 核对。
- **真机待验（S7/S8）**：本阶段未 build/deploy/提交/重启宿主/改 profile。真实新 worker 的 header/catalog 是否只剩 `dsh-doc` 且含 `todo_write`、缺/改文件时健康与工具行为、以及 front/worker/subagent 调 CUA 时宿主按应用审批卡的可达/拒绝/允许/无 UI fail-closed，都需下次部署后按 `docs/SUPERAGENT-REFACTOR-DESIGN-20261219.md` §9 S7/S8 实测。


## P4a S8 补记（2026-12-20，真机）

- **S8 已过**：部署 `d257dbc`（技能路径 `createRequire` 修复）+ `5ca4940`（worker 本地 `todo_write`）后，真机 worker `request/header` 36 个工具，含 `skill`、`todo_write`；worker 实际调用 `skill(dsh-doc)` 返回 `# DeepSeek Harness documentation`，调用 `todo_write({todos:[…]})` 返回 `{todos,counts}`（探针票 `eb315a40…` / `dd92bdc3…` / `1eab9328…`）。
- **必须的 profile 配置**：rc.4 的 `dsh-timeline`（入口 id `timeline-experimental`）默认 `allowTodo:false`：对它管辖的 agent `tools.restrict({deny:['todo_write']})` 并在 guard 里拒绝 `todo_write` 调用（提示用 `timeline_tree`/`timeline_tasks`，而 worker preset 没有这两个工具）。要在 profile 的 `cordis.patch.yml` 加（示例见 `examples/profile.cordis.patch.yml`）：

```yaml
- id: timeline-experimental
  config:
    allowTodo: true
```

  不加这一条，worker 的 header 永远不会出现 `todo_write`（无论 preset 是否提供）。该配置 volatile，改完 profile patch 热生效。本仓库的部署脚本不管 profile 自己的 `cordis.patch.yml`，手工保留这一条。
- **宿主 `dsh-tool-todo` 仍没在 worker preset 注册**（单独 cordis 挂载可以；`allowTodo:true` 后 header 里只有 1 个 `todo_write`，返回形状 `{todos,counts}` 来自本地 `src/app/tools/todo.ts`）。所以由 Superagent 的 `executorTools(host, ticket, agent)` 给每个 worker 注册本地 `todo_write`（写 `todo/write` 事件）；宿主 preset 里的 `tool-todo` 行留着无害。
- 前台白名单（`FRONT_ALLOWED_TOOLS`）未变，本次没有给前台发 `todo_write`。

## P4a S7 补记（2026-12-20，主人实读）

- **按应用审批按窗口记住**：主人查明，一次性的应用访问审批记住的范围是**窗口**，不是全局。前台对话窗（`frontSessionId`，本窗口）允许过 `哔哩哔哩.exe` 之后，该窗口再 `cua.getApp(...)` 约 2.1s 无卡直接成功（不用一直允许）；换一个窗口不继承这份授权。
- 所以 worker / 子代理窗口的 `cua.getApp` 拿不到前窗的授权，而它们请求审批时没有可点的界面、没人应答，结果是 `APP_ACCESS_TIMED_OUT`（未授权，fail-closed）；隐藏调度窗（orchestrator）本来就不提供 CUA 工具（`forbidCua`/`hideCuaPrompt`）。这是宿主策略的预期结果，不是缺陷：**该 B 站应用实际只有前台对话窗这个窗口可以操作**。
- 对角色矩阵的含义：`engineer`/`research` worker 与子代理保留 `cua_run_code` 工具面（宿主 CUA 自己的按应用审批仍在），但按上述按窗口策略，未获该窗口批准的应用请求都会超时未授权；需要 CUA 操作外部应用时由前台对话窗来做。

## 部署与回滚操作（本机，2026-12-20 实测）

### 构建 + 部署（本机三副本）
1. 构建：`node node_modules/tsdown/dist/run.mjs`（`pnpm test`/`pnpm build` 偶尔被 pnpm 依赖检查的 EPERM 拦住时，直接用它、`node node_modules/typescript/bin/tsc --noEmit`、`node node_modules/vitest/vitest.mjs run`）。
2. 写副本：`node scripts/deploy-local.mjs --deploy --no-build`。先备份到 `default-workspace/_backup/deploy-YYYYMMDD-HHMMSS/`（两目标写前文件 + `manifest.json`），再写 `~/.dsh/plugins-src/dsh-superagent-0.1.0-20261216` 与 `~/.dsh/profiles/desktop/node_modules/dsh-superagent`，并核对 repo / 两 live 三处同清单 sha 一致。脚本**不**调 `plugin_manager`、不重启。
3. 热重载：`plugin_manager set_plugin include:dsh-superagent enabled:false` 再 `enabled:true`（两次 `applied` 即可）。
   - 若报 `HMR transactions cannot be nested`：该回合的异步上下文继承了一次 HMR 事务（例如回合由 FrontBridge digest/wake 的定时器唤醒），DSH 的 `Hmr.runExclusive` 会拒绝嵌套；换一个由真实用户消息启动的回合再调通常即成功（15:36 实测）。
   - 仍失败时的标准重启：先 `node self/windows-busy.mjs`（exit 0 才可），再 `schtasks /run /tn "DSH Desktop App Restart"`；宿主重起后 `DSH_WEB_URL` 会变，会话自动重连。
4. 核对：`superagent_status` 返回的 `health`（runtime/skills/front/relay/notice/launch/delivery/watchdog/recall/assessment/reply/evals/models/local/github/bili）应 ready；live `lib/index.js` sha256 与部署脚本打印值、repo `lib/index.js` 一致。重载后 `watchdog` 先 `starting`，60s 内首 tick 后 `ready`（detail 含 last tick）；`recall` 15s tick 后 `ready`。

### 回滚
`node scripts/rollback-local.mjs <backup-dir> [--apply]`（默认 dry-run）：
- 读 `<backup-dir>/manifest.json`，校验备份逐文件 sha256；列出两目标「要还原 / 不变 / 多余（将移出）」的受管文件（`lib/`、`prompts/`、`local-skills/`、`cordis.patch.yml`、`package.json`、`local-skills.manifest.json`）。
- `--apply`：写回还原文件（临时文件+rename）；目标里**不在备份中**的受管文件移到 `<backup-dir>/rollback-extras/<key>/`（不删除）；写完逐文件 sha 复核；不调 `plugin_manager`。
- 回滚后同样 `plugin_manager` 关→开热重载，并用 `superagent_status.health` 核对（`watchdog` 新起 starting→ready）。
- **2026-12-20 15:36–15:41 live 演练**：`_backup/deploy-20261220-151318 --apply` → live `index.js` 从 `e82cc44c…` 还原到 `28aa0daa…`，热重载后 `watchdog starting / runtime ready`；`deploy-local --deploy --no-build` 重新写回 `e82cc44c…` 并热重载后 `watchdog ready (last tick 07:40:47.467Z)`、`health.recall` ready。备份：`_backup/deploy-20261220-143457`、`144750`、`151318`、`153904`、`160524`。
- 备注：本机 `github.com:443` 偶发不通而 `api.github.com` 可用；`git push` 连不上时可走 `gh-agent.exe api` 的 git-data API（blobs→tree→commit→PATCH ref；blob 内容用 `git cat-file blob` 取，**不能**读 CRLF 工作区文件）。
