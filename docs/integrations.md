# APIs and integrations

Connect agents and external services. Server credentials and access controls are covered in [Setup](setup.md);
the [design guide](design.md) explains execution and trust boundaries.

- [HTTP API](#use-without-the-panel) and [MCP / sub-agents](#mcp)
- [ClickUp](#clickup), [Valid Workspace](#valid-workspace) and [external MCP servers](#other-mcp-servers)
- [SQL editor and database permissions](#sql-editor)
- [MongoDB and Redis](#mongodb-and-redis-in-the-sql-editor)
- [Database SSH tunnels](#databases-behind-an-ssh-server), [SSH hosts](#ssh-hosts-for-agents)

## Use without the panel

Send `Authorization: Bearer <token>` with authenticated requests. Use a personal API token for that user's
project access. The server's `LZVR_TOKEN` grants owner access.

```bash
bash scripts/smoke.sh        # create a project + chat, send a prompt, stream the events (real Codex)
```

REST: `/api/projects`, `/api/projects/:id/conversations` (body `{"worktree": true}` for an own worktree),
`/api/conversations/:id/{prompts,queue,cancel,draft,events}`, `/api/conversations/:id/git` and `.../git/{diff,message,mr-description,commit,revert,discard,pull,branches,branch,branch/delete,pull-request}`,
`/api/search?q=`, `/api/conversations/:id/schedules`, `/api/schedules` (`/:id`, `/:id/run`, `/preview?cron=`),
`/api/accounts`, `/api/approvals`, `/api/uploads`, `/api/push/*`.

To create a chat and queue its first message in one transaction, send `POST /api/projects/:id/prompts` with
`{"prompt":"Review the changes"}`. The prompt must contain non-whitespace text. Optional fields are `backend`,
`model`, `effort` and `attachments` (an array of uploaded paths). HTTP 202 returns the chat `id` and `queueId`.
Use `GET /api/projects/:id/chat-defaults` to read the default `backend` without creating a chat.

The project conversation list includes the caller's `pinned` flag. Both operations below return HTTP 204 on success.

| Request | JSON body | Effect |
| --- | --- | --- |
| `PUT /api/conversations/:id/pin` | `{"pinned":true}` | Pin for the current account. Send `false` to unpin. |
| `PUT /api/conversations/:id/archive` | `{"archived":true}` | Archive the chat. Send `false` to restore it. Running work or a pending approval can block archiving with HTTP 409. |

See [chat retention and pins](design.md#chat-retention-and-pins) for cleanup rules and effects on sub-agents.

## Elasticsearch in the SQL editor

Add a connection with engine **Elasticsearch**. Enter the host and port separately (for example
`192.168.72.111` and `9200`), select HTTP with SSL Off or HTTPS with SSL On, and supply a username/password
if the cluster uses Basic authentication. Blank credentials mean no authentication. A default index pattern is optional.
Connections support searches only; panel access and agent access use the existing connection permissions.

Double-click an index in the tree to start a JSON search, or enter a search body:

```json
{"index":"books","query":{"match_all":{}}}
```

`index` selects the index/pattern; other properties are Elasticsearch search-body options. The editor accepts one
JSON object per run/selection. Use `from` and `size` for a specific page. Preview is limited to 9,999 documents
within Elasticsearch's default 10,000-result window; Rows still applies. Nested document values are JSON cells
that can be inspected in the value panel. Aggregations and suggestions appear in a separate result tab.

Download supports Excel, CSV and JSON through the existing export menu. A truncated document result can be
downloaded as displayed, or in full for supported queries using batches of 2,000 and a server-side scroll, cleared after completion or cancellation.
An explicit `size` limits the export too. Download-all requires a document search without `from`, `search_after`,
`collapse`, `pit`, aggregations or suggestions; those results can be downloaded as displayed. Responses over
64 MB are refused, as are timed-out, failed-shard and early-terminated results (including exports). Agent queries honor the cell-length limit; editor results retain full cell values. Narrow `_source` or reduce `size`. SQL (`_sql`), API-key authentication and write APIs are not supported.

The configured host must be reachable from the Dalang server. Test connection reports the cluster version.
No connection to the example endpoint is created automatically.

## MCP

Point an MCP client at `https://<host>/mcp` with the bearer token (Streamable HTTP, stateless). Tools: `list_projects`,
`create_project`, `delete_project`, `list_conversations`, `create_conversation`, `get_conversation`,
`send_prompt`, `list_queue`, `remove_queue_item`, `cancel_turn`, `set_draft`, `get_events`, `list_accounts`,
`unblock_accounts`, `get_approval`, `list_models`, `set_model`, and the project memory's `memory_search`, `memory_save`,
`memory_update`, `memory_forget` (see [Project memory](design.md#project-memory)).

**Two kinds of caller.** An outside client using the main token gets the available administrative and everyday tools. An agent running inside a chat
(with `MCP_INJECT=1`, each turn gets its own short-lived token bound to that chat, set up through
`-c mcp_servers.dalang.url=... -c mcp_servers.dalang.bearer_token_env_var=LZVR_MCP_TOKEN`, plus
`default_tools_approval_mode="approve"` since `codex exec` cannot ask before an MCP call; Claude Code gets
`--mcp-config` and `--allowedTools=mcp__dalang` for the same reason) gets only
`list_projects`, `list_conversations`, `create_conversation`, `get_conversation`, `send_prompt`, `list_queue`,
`get_events`, `list_accounts`, `get_approval`, `list_models`, `set_model` and the four `memory_*` tools. Its token works only on `/mcp`, dies when the turn ends, and the chat
it claims to be comes from the token, not from anything it sends. A `send_prompt` from an agent into a *different*
chat is held until you approve it in the panel (or `POST /api/approvals/:id/approve`).

**MCP activity in chat.** While Codex or Claude Code runs an MCP tool, the chat shows **Calling** with the
server and tool names. Open the response's activity history and select the tool to see its arguments,
duration and result or error. For Claude Code, Dalang saves text results and shows non-text blocks by
type, such as `[image]`. Earlier chats retain only the details recorded at the time.

**Sub-agents and their models.** `create_conversation` takes `model`, `effort` and `backend`; `set_model` changes a
chat's model or effort from its next turn on (its session carries on). `get_conversation` says what the chat runs with
(`effective_model`, `effective_effort`: its own, else the panel's default; `null` leaves it to the CLI), and
`list_models` lists the choices. An outside client may pick anything. An agent may pick any model and effort that
is not above its own chat's: a sub-agent never runs on a stronger model or a higher effort than the agent that starts
it, and an agent never moves its own chat up. Strength comes from the model's name, on one scale for both CLIs (0:
haiku, `*-mini`; 1: sonnet; 2: opus, `gpt-*`; 3: fable). A model whose name it does not know is allowed only when it
is the agent's own, and a model or effort left to a CLI's own default compares only with the same CLI's default
(effort `low` is always allowed). Left out, a sub-agent runs on its parent's effort, and on its parent's model when it
is on the same CLI. The limit holds at every turn: when a chat above a sub-agent has moved down since, the sub-agent
comes down to it from then on, model and effort apart, each only as far as the lowest chat above it needs (on another
CLI, where the model cannot be carried over, its turn fails, and the reason is the report its parent gets). A CLI's own
default model can differ per account (Claude's follows the plan), so for an exact limit set a default model in
Settings → Model & effort. An agent may change only its own chat and the chats it created (`parent` in the
conversation), and the tools tell it to start with the weakest model that fits and go one step up only when a result
falls short.

**Sub-agents.** `create_conversation` from inside a chat makes a sub-agent of it (with `prompt`, its first task starts
at once; with `worktree`, it gets its own branch and folder). In the sidebar each sub-agent sits under the chat that
started it, with its model, and folds away like a project. A prompt an agent sends its own sub-agent in the same
project runs without approval, and when the sub-agent is done (with everything its parent queued) its last answer
comes back to the parent as a new prompt, so the parent goes on without polling. A sub-agent that handed work to
sub-agents of its own holds its report until they have all answered, and the turn that reads their last answer reports
up instead, so a parent gets no "finished" while work below it still runs. Prompts someone else sends a sub-agent are
not reported. **Settings → Sub-agents** sets how many sub-agents one chat may have (default 5, 0 turns
them off), how many levels deep (default 2), and whether agents may send their own sub-agents work without approval
(default on).

**When agents use them.** The agent decides. Every turn that may still start a sub-agent (gateway on, sub-agents
allowed, chat above the depth limit) gets one line with its project id, how many sub-agents it may still start and its
own model and effort, and is pointed at the `orchestrating-subagents` skill
([skills/orchestrating-subagents/SKILL.md](../skills/orchestrating-subagents/SKILL.md)): when to split and when not,
picking the weakest model that fits, briefing a sub-agent, a worktree for one that changes files, no polling, and
checking the reports. Claude Code gets the line with `--append-system-prompt`, Codex as `developer_instructions`.
Sub-agents can use noticeably more of the accounts' limits.

**What this does and does not protect.** It stops an agent from messaging other chats or widening sandboxes through the gateway.
It is not a wall against a hostile agent on the same machine: an agent that
can read files and runs as root can still read `/etc/systemd/system/lzvr-dalang.service` (which holds the main token)
or the database. The gateway removes its own `LZVR_*` variables from the environment of every Codex process, but
keep secrets out of what Codex can read if that matters to you. Agents can also read other chats' events via `get_events`.

## ClickUp

In **Settings → MCP → ClickUp**, save your personal ClickUp API key (`pk_...`, from ClickUp **Settings → Apps**).
Dalang uses the public API for chat history, text messages, tasks, comments, task attachments, time entries, and listing, searching titles, reading or writing Docs.
If the key reaches several workspaces, set a default workspace ID or specify workspaces in your request. Dates use the configured time zone or your ClickUp profile.

**Connect ClickUp MCP** enables two additional operations: searching Doc contents and uploading files directly into chat messages. Sign in as the same ClickUp user and select the workspace where you need these features. Dalang checks that both connections belong to the same user before it uses MCP. API failures are reported directly. Both credentials are stored per person and can be removed separately. The OAuth callback requires an HTTPS panel address or HTTP on localhost.

Once connected, `/mcp` has read-only tools for ClickUp Chat:

- `clickup_whoami`: the ClickUp user it reads as, the default workspace and the time zone.
- `clickup_list_channels`: chat channels, DMs and group DMs, with their workspace. DM names use channel membership.
- `clickup_chat_history`: messages between two dates (at most 93 days per call), oldest first, each with local date,
  time, weekday, workspace, channel (DMs and group DMs included) and author. Options: `workspace_ids`, `mine_only`
  (default: only your own messages), `channel_ids`, `include_replies` (thread replies; one more request per thread) and `limit`.
- `clickup_list_threads`: the latest top-level messages of a channel or DM, to find the one to reply to.
  `clickup_find_people`: the people of the workspace.

The tools only return messages; what to make of them is up to the prompt. For example: *"cek chat ClickUp gue bulan
September, jam kerja gue 09:00-18:00, kapan aja gue lembur (di luar jam kerja atau weekend) dan ngerjain apa?"* The agent
reads the month's messages and works out the late days and the work from their times and content. Work you did not
chat about does not show.

Beyond chat, the same connection reads the rest of ClickUp:

- `clickup_list_spaces`: every space with its folders and lists. `clickup_get_list`: a list's statuses and custom fields.
- `clickup_find_tasks`: tasks by list, space, folder, assignee (`me`), status, tag, due date or part of the name.
  `clickup_get_task`: one task in full (description, custom fields, checklists, subtasks, dependencies, attachments)
  and, on request, its latest comments (`comment_limit`, default 50; `comments_more` says older ones are left). A
  task is named by its id, its custom id (`DEV-42`) or its link. Tasks of several workspaces are listed together,
  last changed first.
- `clickup_time_entries`: time tracked between two dates, with the total of each day and of the range (other
  people's entries only when ClickUp lets you see them).
- `clickup_list_docs` (use `search_in: name` for title queries over the API) and `clickup_get_doc`: Docs, their pages, and a page's text as markdown.

**Each person reads on their own connection only.** From outside, the tools use the connection of whoever signed in
(the main token: the owner's); inside a chat, that of whoever sent the turn. A scheduled turn runs as its creator
while they have access to the project. Only that person may edit the schedule or run it on demand. Someone who has not connected gets no
ClickUp tools, and neither do prompts nobody sent (agents, approvals). Nobody sees or uses another person's
connection, the owner included, and a deleted user's connection is removed.

**Allow sending** is the owner's switch, for everyone: with it, `clickup_send_message` asks to send as the ClickUp
user of whoever sent the turn, and each message waits for that same person's approval (a card in the chat and in
Approvals, shown to them alone). `files` (paths in the chat's folder, at most 5 of 25 MB each) go into the message
itself, where an image shows in place. They are copied when asked, so what is approved is what goes. To a person with
no DM open yet Dalang opens the DM, uploads the files, and posts one message.

For an Announcement, Dalang looks up the post type ID in the selected workspace. If ClickUp returns 404 for
that lookup, Dalang checks up to 500 recent top-level messages in the target channel for an existing Announcement.
It reads the ID from the post metadata. If it cannot find one, it stops without sending a message.

The same switch lets a chat ask for changes, each held for approval the same way, with a card that says what it
does (old value → new value where there is one):

- `clickup_create_task` and `clickup_update_task`: a task or subtask made; name, description, status, priority,
  dates, assignees, tags, custom fields, parent or list changed.
- `clickup_comment_task`: a comment, or a reply to one; with `files` they are attached to the task and the comment
  names each at its end. `clickup_attach_file`: files attached to a task with no comment. `clickup_link_tasks`: a task
  waits on, blocks or is linked to another, or no longer.
- `clickup_log_time`: time worked on a task. `clickup_write_doc`: a Doc (private until shared, or `visibility: public`)
  or a page made, a page's text replaced or added to.

A change is checked when asked (the list, status, people and fields must exist) and made only on approval. A task
moved to another list takes its status from that list: if the list lacks the task's status, the new one must be named. If
ClickUp refuses a step the card says failed; if a step is cut off midway it says unknown, names the steps already
done, and is not made again. Nothing is deleted or archived through these tools, and spaces, folders, lists, goals
and views are not created or changed.

Existing OAuth connections are retained. After upgrading, save a personal API key to enable the gateway tools. Approval cards created before this change can be rejected and requested again under the current API identity.

The agent in the chat needs `MCP_INJECT=1` to reach the gateway. A history request has a budget of 250 ClickUp requests and reports unread channels when it reaches that budget.

## Valid Workspace

### Use Workspace tools in Dalang

Open **Settings → MCP → Valid Workspace** over HTTPS or on localhost. If you set `LZVR_ORIGIN`, use that address.
Choose one connection per Dalang account.

- **OAuth** — Select **Connect read-only** and sign in at `workspace.val.id`. Dalang registers the OAuth client
  automatically, uses PKCE and refreshes the credentials as needed.
- **Token** — Paste a `vwb_` token with read access and select **Connect token**. Dalang checks the token
  and its permissions with `whoami` before replacing your current connection. To rotate it, connect a new token
  and revoke the previous one in Valid Workspace. Keep tokens out of chats.

Dalang stores credentials encrypted per user ID. Codex and Claude Code get the `dalang_validworkspace` MCP server
for the sender. A user without a connection gets no personal server. **Disconnect** only removes your connection.
Deleting a Dalang user
also removes that user's connection. Queued and resumed prompts keep the original sender's ID. Older prompts
without a verified ID run without a personal connection.

If a custom server already uses the personal server's name or token variable, Dalang adds a numeric suffix
to the personal server's name. Custom names and credentials stay unchanged. A personal connection takes
precedence over a custom server named `validworkspace`. If authorization is revoked, Dalang forgets the
tokens and asks you to sign in again. It keeps that shared server out of your turns while you reconnect.

Write access is off by default. The owner can select **Allow write access for everyone**. Each user must then
choose **Connect with write access** and consent in Valid Workspace, or select **Request write access** before
connecting a token with both read and write permissions. Existing read-only connections stay read-only.

For all pasted tokens and write-enabled OAuth connections, Dalang gives the CLI a local, per-turn MCP ticket.
The credential stays on the server. Dalang checks tool metadata at `https://workspace.val.id/mcp`.
In read-only token mode, only tools explicitly marked read-only are available, even if the token permits writes.
With write access, changes and tools with missing or conflicting read-only hints wait for personal approval in the chat and
**Approvals**. Check the tool name and complete arguments before selecting **Approve** or **Reject**.
Only the requesting user can decide while they have access to the chat. Removing access or deleting the chat
cancels pending requests. Reconnecting or disabling writes invalidates outstanding requests.
For a sent message, the original chat receives a short confirmation with the time, message ID and link
when available, plus up to 1,000 characters of quoted text. Other results include text, IDs, links and provider errors, capped at about
12,000 characters. Binary attachments are omitted. People who can open that chat can see the result.
After a restart, Dalang delivers any saved result still waiting to reach the chat. It never repeats the Workspace
action automatically. If the action was interrupted before Dalang saved the result, its status is **Unknown**.
Check Valid Workspace before dismissing it.

### Run Dalang from Workspace

Each person connects their own Dalang account once and chooses one or more projects.
The Assistant uses OAuth. Outgoing Workspace credentials are managed separately.

1. In Workspace **Settings → Outside services**, add the Streamable HTTP server
   `https://<dalang-host>/mcp/workspace`. Sign in on the Dalang panel, check the account and
   project names, then select **Allow access**. No project is selected by default.
2. Set `get_job` to **Read** and `start_job` to **Change**. Set `query` to **Change** when a bot token is saved and query sharing is enabled on any rule, otherwise **Read**. Check these settings
   again after a tool description or schema update, since Workspace may turn changed tools Off.
3. Mention the Assistant with your question. A read needs no project name or ID. With one linked
   project, Dalang uses its context. With several, an unnamed read outside automation uses the default agent without
   project context. A change needs a specific project when several are linked. Both tools accept
   an exact name ignoring case, a unique word such as `Koperasi` in `AHU Koperasi`, or an
   authorized project UUID. For duplicate names, check the path in Dalang's Workspace settings
   and copy the project ID. An ambiguous or unavailable selection returns an error.
4. For a change, select **Do it** in the private Workspace card. Unless automation applies, open Dalang **Approvals** and review
   the project, prompt and thread IDs before selecting **Approve and run** or **Reject**. A project
   chat runs as you. Others with project access can see that chat.
5. To check progress, mention the Assistant again and quote the `job_id` shown on the card.
   For automated tasks the Dalang bot also replies in the original thread.

Manage access in **Dalang → Settings → MCP → Valid Workspace → Run Dalang from Workspace**.
Choose projects and select **Save access** or use **Revoke connection** to remove all access.
SQL reads are off by default for both existing and new OAuth connections and manual tokens.
To enable them, check **Allow SQL database reads** during OAuth consent or in these settings
and save. No reconnect is required. Without this permission, `query` uses only supplied evidence.
Turning the permission off stops the worker and asks the driver to cancel any active SQL or
schema read. Dalang blocks follow-up reads, discards late answers and denies access to saved results.
Turning it back on does not restore those results.
Removing a project discards its pending requests and results. Re-adding it does not restore them.
Other projects keep their jobs. Reads without project context belong to the connection and
require at least one accessible linked project. Chats you already approved continue independently.
A successful new connection replaces the previous one, including any manual token.
**Create MCP token** is for trusted clients that support Bearer tokens. Copy it once to secret storage.

| Tool | Input | Behavior |
| --- | --- | --- |
| `query` (Read or Change) | `question`, optional `project` and thread metadata | Analyzes supplied evidence and can read authorized SQL databases. Returns `done`, `pending` or `failed`. The argument object is limited to 512 UTF-8 bytes. |
| `start_job` (Change) | `prompt`, optional `project`, `stream_id`, `thread_root_id` | Use IDs from the originating conversation. Automation also requires `source_message_id` and accepts `source_seq`. Other requests wait for approval. |
| `get_job` (Read) | `job_id` | Returns `queued`, `running`, `done` or `failed`. Only jobs from this connection and its current projects are visible. |

For example, mention the Assistant with “How many distinct notaries are in staging?”
A question without matching thread metadata creates no project chat. The isolated worker has only `db_list_connections`,
`db_schema` and `db_query` through a temporary loopback endpoint. Project selection controls
the project context. The caller's database permissions apply separately across projects.
Only SQL connections visible to that person with agent access enabled are available.
PostgreSQL, MySQL, MariaDB and SQLite use the driver's read-only mode even on connections
configured for writes. The worker accepts a single simple `SELECT` with named columns or
aggregates such as `COUNT(*)`. It refuses scripts, comments, arbitrary functions and writes.
Database changes still go through `start_job` and the configured approval process.

A worker has up to 20 schema or query calls. Statements have a 10-second timeout and return
up to 100 rows. The database log records the caller, timing, status and row count for each
SQL or schema call, including failures, cancellations and worker timeouts. It omits SQL
literals and driver error details. Dalang rechecks access before delivering data and when retrieving saved answers.
This includes every connection whose metadata the worker received from `db_list_connections`.
For an ordinary `pending` result, mention the Assistant again with the job ID to check its status.

Each structured response includes `job_id` (UUID), `status`, `progress` and, when ready, `result`.
A rejected job has progress `rejected`. After restart, approved chats can resume with the same job ID.
An interrupted read fails with progress `interrupted`. Later chat messages and tool logs stay private.

Workspace allows 15 seconds for a read including initialization, and 60 seconds for a change. The default query
wait is 8 seconds. Set `LZVR_WORKSPACE_QUERY_BUDGET_MS` between 0 and 10000 to tune it. The worker can continue
for up to 120 seconds. The log events `workspace_call` and `workspace_worker` measure response and execution time
separately in `elapsed_ms`. Check **Settings → Outside services** after enabling or disabling query sharing. A new change tool starts Off. Its destructive hint requires an explicit click.

Each Dalang account has one active inbound connection. It allows two concurrent reads, ten
tasks awaiting approval and 1,000 distinct requests. Prompts are limited to 16,000 characters. Dalang computes
a fingerprint per connection and project using the prompt, thread and source message ID.
With a source ID, verification and deduplication both ignore leading and trailing whitespace.
Without a source ID, the exact prompt still matters. Retries retain the original decision across
automation changes. Dalang also checks earlier fingerprints and uses the stored source ID
to recognize old rejections after the prompt has been removed. Use a new message for a new
task. Job payloads expire after seven days.
The fingerprint remains reserved until revocation to prevent replay. Chat retention is independent. Revocation,
replacement, account deletion or lost access removes pending requests and result access.

#### Automatic project tasks and bot replies

Automation requires both a bot token and a matching personal rule. Only the panel owner can
save, replace or remove the token in **Settings → MCP → Valid Workspace → Dalang bot**.
Dalang checks the bot identity and read/write scopes before saving it encrypted. The panel
never returns the saved token. Changes apply immediately. Removing the token cancels pending
bot replies. Personal Workspace connections are independent.

Use a dedicated bot limited to trusted streams. Each user manages **My automation rules**
in **Settings → MCP → Valid Workspace**, below **Run Dalang from Workspace**. Connect your personal
Workspace account via OAuth (read-only is sufficient). Use **Select all projects** and save
access to link the current list at once (up to 200). Under **My automation rules**, choose a
project or **All linked projects**, enter a stream UUID or check **All streams**, then select
**Add rule**. Both options work together. Each applies to future matches too, including projects
you link later. Unlinked projects remain inaccessible. A request runs in one project only.
Specify the project name or UUID when several match.

Dalang checks your personal identity with `whoami` and verifies access to a specific stream
when saving its rule. **All streams** covers channels and direct messages accessible to the bot.
It does not monitor messages. Only an incoming tool call with a verified message from your own
account can trigger automation. Replies go to the originating thread. An exact stream takes
priority over all streams, then an exact project over all linked projects. Only the winning
rule's query sharing setting applies. Dalang asks for confirmation if deleting an exception would enable query sharing through a broader rule.
To keep results private, disable sharing on the broader rule first. With no bot token, new
questions use the ordinary read flow even if multiple projects have sharing enabled.

Changes apply without a restart. Removing a rule blocks outstanding replies for that rule.
Removing project access deletes project-specific rules and stops all-project rules for that project. Replacing or revoking the inbound connection or
personal sign-in clears its rules. Dalang ignores `LZVR_WORKSPACE_BOT_TOKEN` and
`LZVR_WORKSPACE_BOT_RULES`. Save a fresh bot token and recreate any previous rules in the panel.

New and existing rules automate project tasks only by default. On a saved rule, select
**Share query results** and confirm **Enable sharing** to opt in for that project and stream.
This does not grant SQL access. **Stop sharing** cancels outstanding query replies for the
rule, even if sharing is enabled again. Replacing the owner’s bot token allows unfinished
queries to use the replacement after verification. Removing the token cancels pending replies.

For automatic questions, send `stream_id`, `thread_root_id` and `source_message_id` together
with the original Markdown in `question`, including mentions. The 512-byte argument limit includes
these fields. A unique matching rule with query sharing enabled selects the project. Specify `project` if several match.
An automated query returns `pending` with progress `bot_reply_pending`. The isolated worker runs
once and the bot posts the result without a follow-up request. A question without thread IDs
uses the ordinary read flow. Partial IDs fail validation.

The question and filtered answer appear in a project chat visible to everyone with project access.
Only enable rules if the project and stream audiences may see the results, including SQL data.
Revocation blocks future delivery and retrieval of protected results through MCP. It cannot
retract answers already recorded in a chat or sent to Workspace.

For automatic execution, pass the human message ID as `source_message_id` (the root ID if it
started the thread) and copy its Markdown body into `prompt`, including mentions. Only leading
and trailing whitespace may differ. For a reply, include its numeric `source_seq` to locate it
outside the first 50 replies. Dalang requires a message created within the previous 15 minutes
by the mapped staff account. It checks the message, author, thread and stream again before
posting. Deleted messages, changed bodies, bot authors and missing evidence block automation.
This verifies a matching message, not the origin of the MCP call. Protect inbound credentials.

Each source message can start one automated job across projects and grants. Identical retries
on the same connection and project return the previous job. A rolling 60-second window allows
three starts and three outgoing attempts per thread. Excess starts are rejected and excess
deliveries wait another minute. Hashed rate-limit records survive restart and expire after an hour.
Workspace's **Do it** confirmation and existing SQL and SSH policies still apply. After deploying
check that Workspace still enables the updated `start_job` tool as Change.

Dalang verifies the bot identity, scopes and thread before execution and again before delivery.
A failed initial check prevents execution. Unmatched project tasks keep the manual approval flow.
Dalang rejects new automated jobs while the user or project has a queued or running Workspace
task. Retry after that task ends. Repeating an accepted request still returns its existing job.
The bot saves the filtered reply in the encrypted job before sending it. Retries reuse the same
text even if the chat is deleted. A failed delivery is deferred separately from other replies.
The bot sends the first execution's filtered answer or a generic failure notice. It never sends
follow-up chat turns. Each job gets at most three delivery attempts, including failed lookups.
Retries wait one minute and then five minutes, using the job UUID as the idempotency key.
Dalang records each attempt before connecting to Workspace. Interrupted lookups count across
restarts. Waiting for the thread rate limit does not consume an attempt. Monitor `Workspace reply attempt failed` in the
gateway log and use `get_job` if delivery fails. Revoking the connection removes pending replies.
Removing a rule immediately disables automation for that project and stream. Recreating the
rule assigns a new ID, so pending replies from the previous rule stay cancelled.

#### Deploying Workspace OAuth

Set `LZVR_ORIGIN` to the panel's public HTTPS origin on port 443 and leave `AUTH_BYPASS` off.
Workspace requires a public IPv4 address. HTTP on localhost is for local tests only.
Keep the panel's network restrictions in place. Check that the proxy permits Workspace to reach
`/mcp/workspace`, `/.well-known/oauth-protected-resource/mcp/workspace`,
`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` and the
`/oauth/workspace/register`, `/oauth/workspace/token` and `/oauth/workspace/revoke` endpoints.
The user's browser must reach `/oauth/workspace/authorize` and the panel. Avoid logging request
bodies, authorization headers or OAuth query strings.

Registration accepts callback URLs only at `https://workspace.val.id`. Confirm Workspace's actual
callback origin before rollout. The exact registered URL, client, resource URL and PKCE S256
challenge bind each authorization. Consent lasts ten minutes and codes last one minute.
Both live in memory, so repeat an interrupted sign-in after a restart. Revocation changes the
account's connection revision. Earlier consent pages and authorization codes cannot reconnect it.

Access tokens last up to one hour. Rotating refresh tokens expire 30 days after authorization.
Reuse of a consumed refresh token revokes that connection. Expired access tokens return HTTP 401 without counting against
the shared IP's failed-login limit. For 60 seconds after a refresh, Dalang recognizes the old
token hash solely to return the same rejection to delayed requests. Credentials are stored as
hashes, and each job is encrypted separately.

On upgrade, Dalang preserves existing single-project grants, pending jobs, expiration times and
duplicate protection. Older chat results require a recorded link to the approved queue item.

## Other MCP servers

For the owner, **Settings → MCP** has tabs for ClickUp and Valid Workspace, one for every other MCP server the agents get next to this
gateway's own (for Codex and Claude Code alike), and **Add**: an HTTP server (URL and an optional bearer token) or a
command started over stdio (command, arguments, environment). **Add** offers Context7, Playwright and Sentry
filled in; every field can be changed. In a server's tab a switch turns it off without forgetting it.

- **Who gets them**: a turn the owner sent gets every server that is on. Any other turn (another user's prompt or
  schedule, a prompt from another agent, an approval) gets only the servers marked **All users**, with the owner's
  credentials for that server. Unmarked, they never see it.
- **How**: Codex gets `-c mcp_servers.<name>.…` options, Claude Code `--mcp-config` and `--allowedTools=mcp__<name>`.
  A headless run cannot ask before a tool call, so the servers' tools are approved up front, in `read-only` projects
  too: only add servers whose tools you trust there (a browser, an API with a token scoped to reading).
- **Secrets** never go on a command line or back to the panel: the CLI reads the bearer token from
  `LZVR_MCPS_<NAME>_TOKEN` and a stdio server's environment from variables of the same name in the turn's environment.
  An agent's own commands may see that environment too, and the values sit in the database like the ClickUp token,
  so give servers tokens with the least rights they need.
- A server is started by the CLI on every turn that gets it (`npx` downloads the package the first time), and a
  stdio command runs on this machine as the user Dalang runs as. These servers need no `MCP_INJECT`.

**Verify on your versions.** The injected config was run against Codex CLI 0.162.1 (`read-only`: MCP calls work,
writes stay blocked) and Claude Code 2.1.299. An older Codex may not know `default_tools_approval_mode`, and then
refuses every MCP call ("requires approval"). With `MCP_INJECT=1`, start one chat and ask it to list its MCP tools;
if it cannot use them, update the CLI, or unset `MCP_INJECT` (everything else keeps working).

## SQL editor

**SQL Editor** in the sidebar (or the command palette) opens `/sql` in a tab of its own. It is not tied to a chat: the
connections belong to the panel.

- **Workspaces**: the picker next to "SQL Editor" switches between named sets of connections ("Production",
  "Shop Dev", ...), each with its own consoles (kept in the browser) and query history; `/sql#w=<id>` opens one
  directly. Add, rename and delete them and choose their connections (`⋯` beside the picker); a connection can
  be in several, a new one goes into the workspace it was added in, and the first time every connection is in one
  named Default. Workspaces only group: who may open a connection is still set on the connection.

- **Connections** (added, changed and removed with the `+` above the tree and each one's menu): PostgreSQL (and what speaks its
  protocol: Supabase, Neon, CockroachDB, ...), MySQL, MariaDB, MongoDB, Redis, or a SQLite file on this machine (a file
  in `STATE_DIR` is allowed only for an owner-only connection). **Test connection** tries the form before saving and warns about a user whose rights reach past the
  tables (a PostgreSQL superuser or a member of `pg_read_server_files` and the like, MySQL `ALL PRIVILEGES`, `FILE` or
  `SUPER` on `*.*`): read-only does not take those away. Passwords never go back to the panel; like the
  other secrets they sit in Dalang's database. **Who may open it** works like a project's access: everyone, or
  the owner only. **Read-only for everyone** makes the database refuse every write, from the panel too.
- **Other databases on a PostgreSQL server**: a PostgreSQL connection is bound to one database, so by default the
  connection opens only the one it names. **Show every database on the server** lists every database its user may
  connect to (`pg_database`) under the connection, each opened through its own connection. Each console picks its
  database next to its connection, and agents pass `database` to `db_schema` and `db_query`; access and agent access
  cover every database listed.
  MySQL and MariaDB need none of this: leave **Database** empty and every database shows as a schema.
- **Querying**: the tree lists schemas, tables and views with their columns (double-click a table for its first rows;
  its `⋯` menu, or a right click on it, also shows its **DDL** in a new console, asks the agent about it, or copies its
  name or a SELECT; connections, databases and schemas have such a menu too). **Find a database or table** above the
  tree lists every connection, database, schema and table of the workspace with that in its name (from the table
  lists read so far; a server's databases not opened yet can be read from there); a click shows it in the tree. A big database (over 400 tables) lists every table at once but
  reads the columns schema by schema, when one is opened or a query needs them (the table list stops at 100 000).
  What was read (tables, the columns read so far, a server's databases) is kept in the browser (IndexedDB) and shown
  at once on the next visit, with "read 3h ago" beside it; it is read again on **Refresh** (the connection's `⋯`),
  after a statement that changes tables (`CREATE`, `ALTER`, `DROP`, ...), when the connection is edited, and by itself
  in the background once it is a week old.
  Each console tab has its connection, and beside it the database unqualified names are in: on MySQL/MariaDB a
  database of the server (what `USE` picks; "No database" means writing `db.table`), on PostgreSQL a schema, put first
  in `search_path`. That picker is typed in to find one (↑ ↓ and Enter pick, Esc closes). `Ctrl Enter` runs the
  selection or the statement at the cursor, `Ctrl Shift Enter` the whole console, statement by statement, stopping at
  the first error (the results before it stay). A statement returns at most the row limit (100, 500, 1000 or All, which is at most
  100 000; the rest is never fetched) and stops after two minutes; **Cancel** stops it sooner (PostgreSQL `pg_cancel_backend`, MySQL/MariaDB
  `KILL QUERY`, and termination of the SQLite query process). `Shift Alt F` formats the selection or the console (sql-formatter). **History**
  lists the last 300 runs of this browser, to insert or run again. Results stay in tabs below the console: a query
  on another table adds a tab, one on the same table (or the same query again) refreshes its tab, and statements
  that return no rows share an **Output** tab (at most 12 tabs; the oldest go). The maximize button (or
  `Ctrl Shift '`) shows only the results, full screen (the browser's own full screen where it allows it); `Esc`
  brings the rest back. A result's rows copy (those it holds) or download (all of them) as CSV (with a BOM, so
  Excel reads UTF-8), TSV, Excel (`.xlsx`, header bold and frozen), JSON, JSON Lines, SQL `INSERT` statements (for the
  result's table, in the connection's dialect), a Markdown or an HTML table; the download asks for a file name
  (the tab's and the time, to change). A result cut at the row limit downloads as DataGrip's export does: the server
  runs its statement again, read-only, and writes the file as it reads (a batch at a time, never the whole result in
  memory), with no row limit and for up to 30 minutes; the browser saves it as it comes, and cancelling the download
  there cancels the statement. Excel stops at its last row (1 048 576); MongoDB and Redis results are read whole
  first. If the result exceeds 1 000 000 rows, the download reports the limit before creating a file.
  On Node 22, external SQLite scripts and exports require 22.16 or later for statement column metadata.
  Each gateway runs up to four external SQLite jobs at a time and queues up to sixteen more in arrival order.
  A full queue rejects new jobs before execution. Consoles are kept in the browser. Every run opens its own connection, so a
  transaction lasts one run: `BEGIN; ...; COMMIT;` in one go.
- **Every row at once**: an `UPDATE` or `DELETE` without a `WHERE` of its own (one in a string, a comment or a
  subquery does not count), and `TRUNCATE`, does not run straight away. The server holds the whole script and the
  panel asks first, naming each such statement and how many rows its table has now; **Run anyway** runs it. Agents
  are refused such a statement on a **Read and write** connection (`WHERE true` says every row is meant), and on
  **Write with approval** its card says so in red. It reads the SQL as written: a function or a `DO` block that does
  the same is not caught.
- **The result grid**: a click on a cell shows its whole value beside the grid (JSON laid out); a click on a column
  header sorts. A result that is a table's own rows (`SELECT * FROM <table>`, with its WHERE, ORDER BY and LIMIT, of a
  table with a primary key) gets a **WHERE** filter and sorts on the server, and unless the connection is read-only it
  can be edited: change cells (or **Set NULL**), **Add row**, **Delete row**, then **Submit**. **SQL** shows the
  statements the changes make as you edit, and **Submit** shows them once more before **Run**; the server writes them
  (the same code that runs them, values written in as literals for reading). The changes go to the database in one
  transaction, each row found by its primary key with the values as parameters; a row that changed or went meanwhile
  undoes them all. The footer shows the query that read the rows (with the filter and sort order).
- **Ask the agent**: from a result (its query and error, or its first 20 rows) or a table's `⋯` menu (its columns),
  the question goes to a chat of your choice, or a new one in a project, with the connection, the query and the
  tables involved attached, and opens it in the panel. The agent is told whether it may query the connection itself.
- **Agent access** per connection: **Off** (the default), **Read-only**, **Write with approval** or **Read and
  write**. With approval, agents read freely; a script the database refuses as a write (it runs read-only first, so
  nothing of it is kept) waits in **Approvals** (sidebar count, push notification, a card in the agent's chat). An
  user who may open the connection runs it as written (**Approve and run**) or rejects it, and either way the outcome
  is queued into the agent's chat as a message; the agent can also ask `db_approval`. A connection that is not off is
  given to agents through this gateway's MCP (`db_list_connections`, `db_schema`, `db_query`), so chats
  need `MCP_INJECT=1`. An agent only sees connections the user whose prompt it runs may open (with nobody behind it:
  the "everyone" ones). Every MCP caller counts as an agent here, an outside client with a token too. The last 200
  agent queries per connection are logged (**Agent queries** in its `⋯` menu). While any connection is not
  off, every chat turn is also told to reach databases only through these tools (start with `db_list_connections`),
  not with `psql`, `mysql`, `mongosh`, `redis-cli`, a script or credentials from `.env`, unless the person asks for that
  explicitly, and to say so when a database is not listed or is read-only instead of working around it (Claude Code:
  `--append-system-prompt`, Codex: `developer_instructions`).
- **Approval target and recovery**: a database approval records its original connection target. If that target changes,
  or an old approval has no target record, reject it and request a fresh approval. Before dispatch, its status is saved
  as `executing`. If execution is interrupted, the approval becomes `unknown` and cannot run again. For SQLite,
  this includes a timeout or a lost worker connection after dispatch and before confirmation. Check
  the database and any backup to establish what happened before asking for another write. Anyone who may open it can **Dismiss**
  an `unknown` request to remove it from the active list. Its status becomes `dismissed`, with the original outcome
  retained in the recent approval history; dismissal neither runs the write nor confirms success or failure.
  If Dalang cannot parse the stored approval history, it logs a warning and keeps the original data for repair.
  The gateway can still start and serve database reads. Approvals resume after the stored history is valid again.
- **Backups before an agent's write**: before an agent's write runs (on **Read and write**, or when someone approves
  it), Dalang reads the rows its `UPDATE`, `DELETE`, `TRUNCATE` and `DROP TABLE` statements are about to change (the
  same `WHERE`, joins and `WITH`; MongoDB: the documents its updates, deletes and drops match, only the one picked for
  `updateOne`, `deleteOne`, `findOneAnd...` and the like) and keeps them as JSON in
  `STATE_DIR/db-backups/<connection>/` (the newest 200 per connection). They are under **Backups** in the connection's `⋯` menu (when, who, which chat, the SQL, how many rows of which tables; **download** gives the file), and an agent query that took one has a **backup** link in its log. If that read
  fails, or the write would change more than 50 000 rows, nothing runs (`DROP TABLE IF EXISTS` of a table that is not
  there goes ahead; any other failed read stops it). Inserts change nothing that was there and are not backed up.
  Upserts (`ON CONFLICT DO UPDATE`, `ON DUPLICATE KEY UPDATE`, `INSERT OR REPLACE`), `MERGE`, `REPLACE`,
  `ALTER ... DROP`, a PostgreSQL `WITH` whose queries write, MongoDB `bulkWrite` / `$out` / `$merge` and Redis
  writes cannot be read beforehand: they run, and the agent and the approval outcome say they were not backed up.
- **How read-only holds**: the database enforces it, the SQL is never inspected. PostgreSQL runs each statement in a
  `READ ONLY` transaction that is rolled back, MySQL/MariaDB in a session set to `TRANSACTION READ ONLY` (DDL is
  refused there too), SQLite opens the file read-only; each statement gets a fresh connection, so one cannot loosen
  the next. This keeps an agent from writing *through these tools*. An agent with a shell can still reach a database
  whose address and credentials it finds (a `.env` in its project, say), so for a strict limit give the connection a
  database user that may only read.
- **What agents are refused in every mode**: statements that reach past the tables, which read-only alone does not
  stop: `COPY`, `INTO OUTFILE`/`DUMPFILE`, `VACUUM INTO`, `ATTACH`, `LOAD`, `KILL`, `ALTER SYSTEM`, `SET GLOBAL`,
  `CREATE EXTENSION`, functions such as `pg_read_file`, `lo_export`, `dblink`, `query_to_xml`, `LOAD_FILE` (and, on
  read-only connections, `DO` blocks). The list cannot be complete, which is why a user without such rights is the
  real limit (see the warning of **Test connection**).

## MongoDB and Redis in the SQL editor

Neither speaks SQL, so their consoles take their own commands, and some SQL features do not apply (editing rows in the
grid, Format, SQL `INSERT` export, DDL; MongoDB shows a collection's indexes and options instead).

- **Connecting**: host and port, or a whole URI in the host field (`mongodb+srv://...`, `rediss://...`). MongoDB's
  **Default database** and Redis's **Database number** are where a console starts; each console picks its own
  (MongoDB: any database of the server; Redis: db0 to db15).
- **MongoDB** takes mongosh-style commands: `db.users.find({ age: { $gt: 30 } }, { name: 1 }).sort({ name: 1 })`,
  `aggregate([...])`, `countDocuments`, `distinct`, `insertOne`/`insertMany`, `updateOne`/`updateMany`, `deleteOne`/
  `deleteMany`, `findOneAnd...`, index commands, `show dbs`, `show collections`, `db.getCollectionNames()`. Several in a
  console are split at `;` or at each line starting `db.`. They are **read, not run**: values are mongosh's literals
  (`ObjectId("...")`, `ISODate("...")`, `NumberLong(...)`, `/regex/i`, unquoted keys), and anything else (a variable,
  a function) is refused. Documents become rows with a column per top-level field; nested ones show as JSON (whole in
  the value panel). The tree lists databases, collections and views, with fields read from a sample of 20 documents.
- **Redis** takes its commands, one per line (`HGETALL user:1`, `SCAN 0 MATCH user:* COUNT 100`), quoted like
  redis-cli. Replies become tables (a hash's fields and values, a sorted set's members and scores, a SCAN's keys with its
  next cursor beside them, INFO's sections). The tree lists the databases that hold keys and their keys (found with
  SCAN, at most 5 000 per database), each with its type and time to live; double-click reads a key the way its type
  is read (GET, HGETALL, LRANGE, ...). SELECT is the console's database picker.
- **Read-only, the agent rules and asking first** hold for both, but Dalang decides them command by command, as neither
  has a read-only transaction: MongoDB runs only find, findOne, aggregate (without `$out`/`$merge`), the counts and
  distinct; Redis only the commands that read. Agents are also refused `$where`, `$function` and `$accumulator` (server
  JavaScript) and `dropDatabase`, and on Redis CONFIG, EVAL/FUNCTION, KEYS (use SCAN), FLUSH*, DEBUG, MODULE, ACL,
  CLIENT and the like. `deleteMany({})`, `updateMany({}, ...)`, `drop()`, FLUSHDB and FLUSHALL ask before they run.
  **Test connection** warns about a MongoDB user with roles beyond reading (or a server without users) and a Redis
  user that may run every command. A MongoDB user with the `read` role, or a Redis ACL user without write commands, is
  the real limit.

## Databases behind an SSH server

A connection (any engine but SQLite) can go through an SSH tunnel: tick **Connect through an SSH tunnel** and give the
SSH host, port (22 if empty), user, and a password or a private key (paste its text or **Load a key file**; a
passphrase if it has one). The database's host and port are then as the SSH server sees them, often `localhost`. The
host field cannot hold a URI then. A tunnel is opened for each query, tree read or test and closed after it; TLS to
the database still checks the database's own name.

The SSH server's key is trusted on first use: **Test connection** shows its fingerprint (`SHA256:...`) and **Save**
trusts it. From then on a server with another key is refused until the connection is tested and saved again (for a
reinstalled server); changing the SSH host or port forgets the trusted key. SSH passwords, keys and passphrases are
stored like the database password and never sent back to the browser.

## SSH hosts for agents

The **SSH Hosts** page (in the sidebar) keeps logins to servers and VMs that agents may run shell commands on without ever
knowing the login. Each host has a name, label, address, port, user, a password or private key (and passphrase), an
optional sudo password, and a note telling agents what it is ("staging web server, the app is in /opt/app"). Like a
SQL connection it has **Who may use it** (everyone or owner only; it counts for the person an agent
works for) and an agent mode:

- **Off**: agents do not see it.
- **Every command after approval**: each command waits in Approvals (and as a card in the chat) until someone runs or
  rejects it; the output goes back to the agent's chat as a message.
- **Run**: commands run at once, except those that read as dangerous, with `sudo` or without: they wait for approval
  as above, and the card says why. That covers deleting files (`rm -r`/`-f`, `find -delete`, `xargs rm`), wiping or
  formatting disks (`mkfs`, `dd of=`, `shred`, writes to `/dev/sd*`), emptying or overwriting system files, shutdown and
  reboot, stopping or restarting services, `kill`, changing users, passwords, `sudoers`, `authorized_keys` or
  `sshd_config`, recursive `chmod`/`chown`, firewall and network changes, removing packages, containers or Kubernetes
  objects, mounting, piping into a shell or interpreter (`curl ... | sh`, `base64 -d`, `eval`), running a `.sh` file,
  `crontab -r`, dropping database tables and `git reset --hard` or force pushes. **Also hold for approval** adds the
  host's own regular expressions. This reads the command as text, so it is best effort: shell can hide a command (a
  variable, a script written in one call and run in another). For a server that matters, the real limits are a login
  user with only the rights it needs, and "Every command after approval".

Agents get it through this gateway's MCP (`MCP_INJECT=1`): `ssh_list_hosts` gives each host's name, label, note and
mode only, never its address, user or secrets; `ssh_exec` runs one command (`host`, `command`, optional `sudo` and
`timeout_seconds`, 60 s by default, at most 600) in a fresh session without a terminal or input and answers with its
exit code, stdout and stderr (the start and end of long output, 100 KB at most); `ssh_approval` tells what became of a
held command. `sudo: true` first asks whether sudo needs a password there (`sudo -n`); if not (NOPASSWD, a cached
login) the command runs through `sudo -n` and no password is sent at all. Otherwise it runs through `sudo -S -k` with
the sudo password (or the login password) written to sudo's input, and the command's own input is `/dev/null`, so the
password never reaches it; with a key login and no sudo password, sudo must not ask. When a host is removed or
pointed at another address, port or user, the commands still waiting for approval on it are rejected and their chats
told, so an Approve never runs one on a server it was not asked for. The password, passphrase, sudo password and every
line of the private key are replaced by `[secret]` in whatever a command prints, so `cat` of a file holding them does
not hand them over. While any host is open to agents, every turn is told to use these tools instead of `ssh`, `scp` or
keys of its own. Each command goes into the host's log, shown under its form.

SSH approvals also save `executing` before dispatch. After a restart interrupts execution, their status is `unknown`
and the original approval cannot run again. Check the server's actual state before requesting another command.
Anyone who may open it can **Dismiss** an `unknown` request to remove it from the active list. Its status becomes `dismissed`,
with the original outcome retained in the recent approval history; dismissal neither runs the command nor confirms
success or failure.

The host's key is trusted on first use as for an SSH tunnel: **Test connection** logs in, shows the key's fingerprint
and what the host is (`uname`, the user), and **Save** trusts it. Until then, or after the key changes, agents are
refused. Changing a host's address, port or user drops its saved password, key, passphrase and sudo password (they
must be given again), so a saved login is never sent to another server; secrets never go back to the browser. A login an agent cannot see still lets it do whatever that user may on the host: give it a user with only the
rights it needs, and prefer "after approval" for servers that matter.
