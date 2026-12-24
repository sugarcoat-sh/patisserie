# @patisserie/meshd

The node runtime. It joins an account's mesh, serves RPC and event streams to the account's devices, and runs coding-agent harnesses in threads: Claude Code through its SDK, Codex through `codex app-server`, pi through `pi --mode rpc`, and Google's Antigravity CLI through `agy acp` (the Agent Client Protocol). It also bridges SSH along links, handles link requests (`meshd request-link`), and spawns child nodes through a pluggable `ContainerRuntime`. A node that spawns children answers for their threads too: each child sends its threads' events up to it, it keeps them (`src/threads/children.ts`), and devices only ever talk to it (see the orchestrator's README).

A follow-up message can select another model, reasoning effort or harness. If a turn is running, the
message waits for it to finish. Within one harness the node resumes its native session. When changing
harnesses it starts a fresh session in the same folder, with a bounded recap of prior user messages
and assistant replies. Switching back includes the intervening turns. Background tasks in the old process stop with it.

When a new Codex thread finishes its first turn successfully with only a prompt for a title,
meshd asks a separate session to summarise up to 2,000 characters of the opening text, excluding
attachments. Automatic selection uses Codex's first available Luna, Terra or Sol model, in that
order. Settings → Credentials saves the choice in the vault as `PATISSERIE_TITLE_MODEL`
(`harness/model`, `off`, or absent for automatic). `PATISSERIE_TITLE_ALL=1` opts other harnesses
into the same fallback. A missing model or failed request leaves the title alone. The request
uses the selected agent's account and its usage is separate from the conversation's turn totals.

Claude Code and Codex are kept up to date between releases (`src/harness/harness-updates.ts`,
`versions.ts`). A server (a node with no parent) asks npm, two minutes after starting and every six
hours, for the newest Codex (npm's `latest`) and the newest Agent SDK in the range this meshd is built
against (`^0.3.x` now: a newer range waits for a release), and installs them unless told not to
(`harness-updates.json` in its state), into `versions/<harness>/<platform>/<version>/` in the harness
folder. The platform includes the C library on Linux, so an Alpine server and its Debian thread
containers can share the folder without running each other's binaries. Each copy is built in a folder
of its own and renamed into place, under a lock several nodes sharing the folder respect. The harnesses
run the newest copy they have, from their next session on: Claude the newest of the SDK beside meshd,
the one in the harness folder (the desktop app's) and the updated ones; Codex the newest of its first-use
install and the updated ones, unless a `codex` on the PATH (the machine's own, never updated) comes
first. A thread container asks its server which versions it runs when it starts (`harness.versions`,
only its own containers may), and installs the ones newer than its own before its first session
(waiting three minutes at most). Settings → Servers shows each server's versions, with *Check for
updates*, *Update agents* and *Update agents automatically* (`harness.updates.*`, the
`harness-updates` capability).

The Antigravity CLI (`agy`, `src/harness/antigravity.ts`) is driven the way an editor drives it,
through `agy acp`: meshd sends the user's prompts and shows what agy reports, and agy runs the agent
itself, with its own sign-in, tools and model calls. That is what Google's Antigravity terms allow
("running the unmodified Antigravity harness through its supported interfaces … including wrapping it
with a third-party UI (for example, via Agent Client Protocol)"); they forbid using its sign-in or
tokens outside it, modifying it, using it as a raw model proxy, and sharing one person's plan between
people. So meshd never reads agy's credentials or calls Google itself (so there's no usage reading),
and installs agy, when it isn't on the PATH or in `~/.local/bin`, with Google's own install script,
unchanged, into the harness cache. agy uses a `GEMINI_API_KEY` from the vault, or else its own Google
sign-in, which works with a Google AI subscription: `agy` run on the machine, or `agy acp --login`
from the app (`harness.login`, a Google link out and its code back in; agy keeps what it gets). A server
whose threads run in containers shares one agy folder with them, found with the runtime's
`sharedFolder`: a volume at `/root/.gemini` (like Codex's `/root/.codex`), or else `antigravity/` in the
harness cache they share already, so it needs no setting up; each container is told which
(`MESHD_ANTIGRAVITY_DIR`). meshd runs agy with
`--gemini-dir <that folder>` and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, agy's own switch to keep its
sign-in in a file there rather than a keychain the containers can't see. So signing in once on the
server signs in its threads, all of them one person's. A server whose containers share neither
doesn't offer the sign-in, and takes only a key; the app says which servers can't, and why. The models and
thinking levels come from a session agy is asked to make, never prompted. Approvals map onto agy's
modes (`accept-edits` for `risky`, `default` for `ask`, `--dangerously-skip-permissions` for `auto`),
meshd's context goes in through agy's `_meta.antigravity.systemPrompt.append`, and model errors, which
agy reports as text in the reply, fail the turn.

Threads can start threads. From an agent's shell, `meshd spawn-thread "<prompt>"` starts another thread
on this node's spawner (or this node), or with `--on <node>` on any node it's linked to (see
`src/delegation.ts`). The app reaches the new thread from the agents card of the one that started it,
not the thread list, and archives and deletes it along with that one. When it finishes a turn, its
reply arrives in the starting thread as a message (`--wait` waits for it instead).
`meshd send-thread <id> "<message>"` gives a thread it started more to do (`thread.message`, which only
an admin or the starting thread's node may call): it steers the running turn or starts the next, and
the reply comes back the same way, or to `--wait`. `meshd thread-status [id]` says how the threads it
started are doing. Run `meshd spawn-thread` with no prompt for every option.

An agent can leave work running between turns, such as a background command, a Claude Code monitor or
a background subagent, and that work can wake it later to start a turn with nothing sent. Such a turn is
kept like any other (`turn.started` with `origin: 'harness'`, no input, by the node), and the app marks it
as woken by a background task. What's running is the thread's `background` (Claude's
`background_tasks_changed`), shown under the conversation. It's cleared when the harness exits or meshd
restarts, since the tasks stop with it. Only Claude reports this so far (`src/harness/claude.ts`,
`ClaudeTurns`).

A thread reports how full its agent's context is (`context`: tokens, the window, where the harness
compacts by itself, and when the provider's prompt cache of it expires), and what can be done about
compacting it (`compaction`), for the app's agents card and composer. Claude's comes from each request's
usage and `getContextUsage`; Codex's from `thread/tokenUsage/updated`. A compaction, by the harness as
the context fills or asked for, is a notice (`code: 'compacted'`, with the tokens before and after) that
is in progress while it runs. `thread.compact` compacts now, in a turn of its own (`turn.started` with
`origin: 'compact'`, no input; Claude's `/compact`, Codex's `thread/compact/start`), which can't be
steered: a message sent meanwhile waits for it. `turn.send` with `autoCompact: false` keeps Claude from
compacting by itself during that turn (through the session's flag settings). And the node compacts an
idle Claude thread whose context is at least `IDLE_COMPACT_MIN_TOKENS` shortly before its cache expires
(5 minutes before an hour's cache, 45 seconds before five minutes'), so the next message doesn't read it
all in again: planned as `compaction.plannedAt`, called off by any turn starting, and by the user for
this time (`thread.update`'s `idleCompaction: 'skip'`) or for the thread (`'off'`). Claude Code's own
idle compaction is turned off, so that what the app says will happen is what does. See
`src/threads/threads.ts` (`planIdleCompaction`).

Agents get secrets as files, never in their environment: the vault's secrets for the thread's folder,
and any the user gave when the agent asked with `meshd request-secret <NAME> "<why>"` (it waits for the
answer, and prints the file). Each thread has a folder of its own in the run dir, named in
`$MESHD_SECRETS`, and SSH keys among them are handed to git (`GIT_SSH_COMMAND`). A server's containers
get theirs from the server (`creds.pull`, picked by the folder on the server) rather than in their
environment. See `src/secrets.ts`.

An agent can ask the user questions and wait for the answer: Claude through its AskUserQuestion tool
(which comes through the SDK's `canUseTool` under every approval policy), Codex through
`item/tool/requestUserInput` (enabled outside plan mode with `features.default_mode_request_user_input`),
and any harness with `meshd ask-user "<question>" --option "<label>: <meaning>" …`, which prints the
answer (agents whose harness has no question tool of its own are told about it). The question is
recorded as `question.asked`; the app answers with `question.answer`, and `question.answered` is
recorded, without the answer to a secret question. Who waits for an answer is kept only in memory: a
question whose turn ends goes unanswered (`expired`), and a message from the user (or from the thread
that started this one) while one waits answers it as `replied_in_chat`. If `ask-user` stops waiting
before the answer comes, `--wait <id>` picks it up, and one never picked up goes to the agent as the
next message. See `src/threads/questions.ts`.

An agent shows the user a page (a chart, an interactive demo, a mockup) with `meshd show-page
<file.html>`: one self-contained HTML file, which the command reads as the agent (never meshd, which
may be root) and meshd copies into `<state>/pages/<thread>`, so it's shown as it was whatever happens
to the file. It's recorded as a tool call of meshd's (`pageCall` in core), so an app from before pages
shows it as a step, and deleted with the thread. The app reads it with `fs.read` and runs it in a
sandboxed frame. The item keeps the agent's file as `source`: showing the same file again is a new
version of the page, which the app shows in place of the earlier ones. What the page saves of how the
user left it comes back with `page.state` and is recorded as a `page.state` event; whatever was saved
since the agent last heard is added, in meshd's words, to the next input the harness gets. See
`src/threads/pages.ts`.

Files the user attaches, other than images (which travel inline), are uploaded with `fs.upload` in
pieces, in order, into `.patisserie/attachments/<id>/<name>` in the thread's folder, which a
`.patisserie/.gitignore` of its own keeps out of git (and the checkpoints). A thread that hasn't started
yet has them uploaded to its server, in the folder it's about to start in, which its container mounts.
The message then carries text telling the agent where the file is, with the file noted beside it
(`fileInput` in core) for the app to show, so a node from before this passes it on as text. `fs.read`
takes an `offset` and says where it read from, so the app reads a video in pieces; a node from before
answers from the start without saying, and the app plays only what fits in one piece. Agents are told
that a markdown image of a file in a reply shows it, a video's playing. See `src/uploads.ts`.

Each turn's changes are the difference between two snapshots of the thread's folder, when it's a git
repository: commits under `refs/meshd/<turn>/` there, which leave the user's index, branches and files
alone. They're kept until the thread is deleted, and then removed, for git to clear away in its time. See
`src/threads/checkpoints.ts`.

A message is taken once. The app gives it an id (`turn.send`'s `turnId`), which its item in the thread
keeps, so when the connection drops before the answer comes, the app sends it again and a node that has
it only says so. Threads whose nodes do this say `messageIds` in their summary. A new thread asked for
again gets the container it has (the `resend` capability). A message that has to wait for its turn (the
agent can't be steered, or is compacting) is kept in the node's database, so it still has its turn after a
restart. Stopping a turn stops the messages waiting for it too: they join the conversation there, and the
agent is told of them with the next message, as it is of any the turn ended before it had. See
`src/threads/threads.ts`.

An admin pushes the vault with `creds.push`, saying which version of it that is (`revision`), and
`peer.info` says which one a server holds (`vaultRevision`), so a device pushes again only to a server
whose vault is older than its own. The same contents again restart no agent. See `src/credentials.ts`.

The vault's home files (config at `~/…` paths, for any harness) come the same way, and are written over
the home folder before each harness starts, removing ones taken out of the vault since. Only a node in a
container of its own does this (`MESHD_ISOLATED=1`, set by a server whose runtime is Docker or Apple's):
anywhere else the home folder is the user's. See `src/home-files.ts`.

The vault's MCP servers and skills come the same way too, but are for every node, as nothing of them goes in
the home folder or the project. A thread's are picked by its folder and harness as its harness starts. An MCP
server's `${NAME}`s are filled in from the thread's secrets, then its agent's environment, and it's handed over
through the harness's stdin, never its arguments: Claude through the SDK's `mcpServers`, Codex as `mcp_servers.<name>`
in `thread/start`'s config (so it joins those in `config.toml`), agy in ACP's `mcpServers`. pi has no MCP. One whose
secret isn't there is left out, and the user and the agent are told; so is the user when Claude or Codex says one
didn't start (agy doesn't say). Codex asks about MCP tool calls through `mcpServer/elicitation/request`, which is
shown as an approval; an MCP server's own questions to the user are cancelled. Skills are written to a folder of
the thread's in the state dir, laid out to suit every harness: a Claude Code plugin, Codex's `skills/extraRoots/set`,
pi's `--skill`, and one of agy's `additionalDirectories`. See `src/mcp.ts` and `src/skills.ts`.

The app keeps skills' files out of the vault's record, which has a size relays will take, in sealed records of their
own (`packages/core/src/skills.ts`), and pushes nodes the files. It may push before it has read them all: a skill
without `files` keeps those the node holds with the same `hash`, and `skillsRevision` is only sent once all are there.
`skills.find` and `skills.read` look through a git repository for the app, without checking anything out
(`src/skill-repos.ts`).

A server can lint what its threads write (`src/lint/`), whichever harness wrote it: as a turn completes, the
lines it added, by its two git snapshots, are checked with [ast-grep](https://ast-grep.github.io) (installed from
npm on first use, at the version in `linter.ts`, beside the harnesses' own copies). It's off until turned on in the
app, under the server in Settings (`lint.status`, `lint.configure`, the `lint` capability). With `report`, what's
found is a notice (`code: 'lint'`) at the end of the turn. With `fix`, the agent is also asked to fix it, in a turn of
its own, once: what that turn leaves is only reported. Nor is it asked when a message is waiting already. The rules are
the ones in `src/lint/starter.ts`, and the user's own, files of ast-grep YAML in `<state>/lint/rules/` on the server
(`.yml` or `.yaml`; rule ids have to be unique, so one per language). One named like a starter rule, such as
`any-cast.yml`, replaces it, and an empty one turns it off. In the code, a comment `ast-grep-ignore` above a line leaves
it out. Each server has its own: they aren't in the vault, and servers don't share them. A thread container asks its
server for them (`lint.rules`) as each turn starts and ends. Not checked: folders that aren't a git repository's root, a
turn that changed more than 300 files, and which of two threads working in one folder at once wrote a line.

The app shows how much of each subscription is used, its 5-hour and weekly windows, as its servers have
it (`src/limits.ts`). Providers say how much is used with every request an agent makes, and Claude Code
(`rate_limit_event`) and Codex (`account/rateLimits/updated`) pass that on, so the server's reading
follows its agents at no cost: a thread's container sends it up its `child-threads` channel (`limits`).
Every new reading goes to the apps that are connected, over their `usage` channel (`src/usage-feed.ts`, the
`usage-live` capability), whichever page they show, so the Usage page has it at once and moves as the
agents work. They can also ask (`harness.limits`, the `limits` capability), and are answered at once with
the latest there is.

The server can also read it with the credentials it holds, starting each harness just to ask: Claude
Code's `/usage` through the SDK, or Codex's `account/rateLimits/read`. Neither calls the model. It does
when an app asks and the reading is over a minute old (the open Usage page asks once a minute), on
Refresh, when an app connects and there's no reading from the last ten minutes, when a window starts over
while an app is connected, and as agents work, once a minute at most, for a harness whose requests don't
say.

How the windows filled up is kept for 30 days in `meshd.db`, a point per change (`src/limits-log.ts`),
for the page's chart and forecast (`harness.limits.history`, the `limits-history` capability).
A Claude token from `claude setup-token` can run Claude but not read usage, so a server can be signed
in just for that from the Usage page (`harness.login` with `purpose: 'limits'`): an ordinary `claude
auth login`, kept in `<state>/claude-limits` (its own `CLAUDE_CONFIG_DIR`, so on macOS its own
keychain item) and used for nothing else. Threads keep the vault's token. Each server signed in this
way has its own sign-in, so any number can be.

The Usage page's tokens, cost and time come from the servers too, so every device shows the same. A
server records what each turn of the threads it answers for used, its own and its children's, as the turn
ends, in `meshd.db` beside their events (`src/threads/usage-log.ts`), and keeps it when the thread is deleted. Threads from before it did are
recorded from their history once, in the background. Each turn goes out over the `usage` channel as it's
recorded; the app keeps them, says how far it got when it connects again, and adds them up. A server from
before that channel is asked for what it has recorded since the last time (`usage.turns`, the `usage`
capability); for one from before that, the app counts the turns it has seen.

What a turn used is also split by model (`Usage.models`), as its subagents may run others. Claude Code's
results carry the session's running total rather than the turn's, going on from where it was when a
session is resumed, so a turn's is what was added since the last (`ClaudeSpending` in
`src/harness/claude.ts`). Nodes from before `models` recorded that total as each turn's cost; the app
works out from them what each turn cost by itself (`withOwnCosts` in `apps/web/src/lib/usage.ts`).

Needs Node 22.13 or later (it uses `node:sqlite`; Alpine is fine); `sshd` and `socat` for the SSH bridge; `script` (util-linux, or BSD's on macOS) for signing Claude Code in from the app.

`npm install` at the repository root installs it with the rest of the workspace; run the commands below in this folder.

```sh
MESHD_ACCOUNT=npub1… MESHD_RELAYS=wss://… npm start   # from source, with tsx
npm run build        # dist/meshd.mjs, plus dist/package.json naming the native packages to install beside it
npm run typecheck
npm test             # an in-process mesh: adoption, spawning, links, key rotation
```

State lives in `$XDG_DATA_HOME/meshd` (node key, event log, harness installs); runtime files (sockets, credentials) in `$XDG_RUNTIME_DIR/meshd`. Of the event log, what you sent, how each turn ended and what was deleted wait for the disk; the steps between don't, so the machine losing power can lose the last few seconds of those (a thread's own node waits for them all, see `src/threads/database.ts`). `src/config.ts` lists every `MESHD_*` variable.

As a library, `startMeshd` takes the config and an optional container runtime; the orchestrator is meshd with one (Docker, Apple's containers, or plain processes). After upgrading Codex, regenerate its protocol types with `npm run codex-types`.

## Notifications

A server notifies the user's devices when a thread is done or needs them, its own threads and its
children's (`src/push/notifications.ts`, the `push` capability). A device that wants them gives each
server its browser's push subscription and the VAPID keys it made for it (`push.subscribe`), kept in
`<state>/push.json`. The server encrypts each message for the device (RFC 8291, `src/push/web-push.ts`)
and posts it to the browser's push service, which can see which device it's for, when, and how big it
is, but not what it says.

What's worth saying is an approval, a question or a request for a secret, and the end of a turn,
unless the user stopped it, it only compacted the conversation, another agent started the thread, or
a monitor or subagent is still running and will wake the agent. It waits three seconds first, in case
the user answers or the next turn starts. Apps say when the user is at them and which thread is in
front (`push.presence`, repeated every 20 seconds): nobody is notified of that thread, and of others
only the devices in use are, if they take any.

## Clearing old data

Deleting a thread leaves its space in `meshd.db` for what's written next, so the file never shrinks by
itself. The app's Settings → Account → *Clear old data* has a server give it back (`data.clear`, the
`clear-data` capability): the database is written again without it (`shrinkDatabase`), which holds the
server up meanwhile, and the logs of threads on the host runtime are cut to their last 256 KB. No
thread loses anything.

## Nostr traffic

Run `meshd nostr-stats` on a node to see its sent and received event counts, event JSON sizes in
bytes and subscription retry count since startup. Counts include each relay separately, failed
publish attempts and query results. They exclude WebSocket framing and subscription commands.

A node asks each relay that has said nothing for a minute for an event that doesn't exist, and connects
again when no answer comes: a connection that died without a word would leave it deaf to every device.
When no relay could be reached, or the machine was asleep, it tells the account's devices once it's back.

The spawner sets `MESHD_PARENT_FEED=1` when it can supply signed mesh records over the existing
`child-threads` channel. A child asks with its first thread list, verifies the records itself and
uses Nostr for signaling. It subscribes directly to mesh records if the feed is missing for ten
seconds, or immediately with an older spawner. It never advertises for adoption.

The spawner lists existing compatible sibling targets in the signed child node record. An explicit
unlink overrides the list across renewals. Older images and external targets still use individual
links. The spawner sets an expiration on new explicit child links and renews its active grants with
the child. Records already on relays keep their original expiration.

## Cleaning up relay records

Relays keep records nothing uses any more: the node records, links and key wraps of thread containers
that are gone. Only a record's author can ask relays to delete it (NIP-09), so each server cleans up
after itself (`src/nostr-cleanup.ts`, rules in core's `cleanup.ts`). It reads every record it signed
from each relay a page at a time (public relays cap a query's answer), and reclaims only records about
nodes it spawned, or the mesh revoked, that are neither members nor among its runtime's containers.
It never reclaims revocations, links to servers, or anything an admin signed. Before asking, it writes
the originals to `<state>/nostr-archive/<time>.jsonl`. It sends one deletion request per 50 records to
every relay, forgets them so it never passes them on again, then checks what each relay still holds.

It runs by itself 10 to 30 minutes after starting, then daily (`MESHD_NOSTR_CLEANUP=0` turns that off),
and doesn't ask about the same record again for a week. Settings → Developer → Storage & cleanup in the
app previews it and runs it on request (`nostr.cleanup`, the `nostr-cleanup` capability). Every peer's
relay repair also skips records about revoked nodes, and a spawner's records about nodes no longer in
the mesh, so they aren't put back.

## Private children

A thread container started from an image labelled `patisserie.private-child=1` (and every host-runtime
child) is private: it never touches Nostr. Its spawner sets `MESHD_PRIVATE_CHILD=1` and passes no
relays, STUN servers or mesh key. Nothing about it is published: no node record, no links, no revocation
when it stops. The spawner keeps it in a local directory (`<state>/private-children.json`, see
`src/directory.ts`) with a signature from the child binding it to that server.

The two connect over ordinary WebRTC, but the sealed offer and answer travel through the runtime
(`ContainerRuntime.exchange`: `docker exec`, `container exec`, or the child's local socket on the host)
as `meshd child-offer`, not through relays. The child accepts only its parent. Once connected, the parent
sends it the public identities and links it needs on `parent-view-v1`, and waits for the child to apply
its SSH permissions before forwarding the first call.

Access is decided by the server:

- Server → child: always.
- Child → its server and the servers its server may reach: inherited.
- Child → sibling, or a child on another server: only after `meshd request-link`, which its server
  grants locally, and across servers only when the two servers are linked both ways.

Linked servers exchange their children's identities and grants on `private-children-v1`, checking each
binding, so a server can only vouch for its own children. Traffic to and from a private child always
goes through its server, which rechecks links before forwarding `control` or `ssh:*` channels. Unlinking
the servers, or losing the spawn grant, drops the access. The sweep never removes a private container
just because the public mesh doesn't list it.

Images without the label, and runtimes without `exchange`, keep the older path described above.
