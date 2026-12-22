# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- App previews: **Preview app** in the chat tools, or a `localhost` link in an answer, opens a web app that runs on
  Dalang's machine. A confined headless Chromium there opens it and the panel shows its picture, so no port, domain or
  setting is needed. Needs Linux 6.7 or later and a Dalang that does not run as root; the Docker image grows by about 480 MB.
  See [App previews](docs/setup.md#app-previews)
- A mobile inbox with project and status filters, bottom navigation, and quick access to Approvals and Workspace
  from a conversation.
- Pins sync across devices for each account. A pin from any user protects the chat and its sub-agents from
  automatic deletion. See [migration and retention](docs/design.md#chat-retention-and-pins) before upgrading.
- Project settings for renaming a project, uploading an `.ico` icon and managing access. The owner can also
  change the sandbox for future turns. The project folder stays in place.
- [Valid Workspace](docs/integrations.md#valid-workspace) integration with personal connections, approved
  actions, query jobs and the option to run Dalang from Workspace.
- ClickUp posts: `clickup_send_message` takes `post` (`title`, `kind`: announcement, discussion, idea or update;
  announcement by default) to start a post in a channel instead of a plain message. The workspace's own subtype id
  is looked up when asked, and the approval card shows the post's kind and title. ClickUp takes no files on a post,
  so its files follow as the first reply in its thread; if they fail, the post still counts as sent and the chat is
  told to check the thread
- Projects can be shared with selected users: **Project settings → Project access** picks Everyone or Selected users, and
  lists the users to tick (`members` on `POST /api/projects` and `PATCH /api/projects/:id`). A ticked user may open
  the project in the panel and over `/mcp`; with none ticked it is the owner's alone
- ClickUp beyond chat: agents read spaces, folders and lists, tasks (with comments, checklists, custom fields and
  dependencies), time entries and Docs (`clickup_list_spaces`, `clickup_get_list`, `clickup_find_tasks`,
  `clickup_get_task`, `clickup_time_entries`, `clickup_list_docs`, `clickup_get_doc`). With "Allow sending" on they
  can also ask to create and change tasks, comment, edit checklists, tie tasks, log time and write Docs
  (`clickup_create_task`, `clickup_update_task`, `clickup_comment_task`, `clickup_checklist`, `clickup_link_tasks`,
  `clickup_log_time`, `clickup_write_doc`); every change waits for the approval of whoever sent the turn, on a card
  that says what it does. Nothing is deleted through them. A bare custom task id (`DEV-42`) is now found too.
  Files from the chat's folder can go along: attached to a task alone (`clickup_attach_file`) or with a comment that
  links them (`files` of `clickup_comment_task`)
- Project memory: facts kept per project from its chats and shown to every later chat on Codex and Claude Code
  alike. They stay when the chat they came from is deleted. After each finished turn a small read-only request picks
  what is worth keeping (Settings → Project memory, `AUTO_MEMORY=0` turns it off); agents get `memory_search`,
  `memory_save`, `memory_update` and `memory_forget`, and people a memory button in the chat header. Each person also
  has a memory of their own preferences, shown to every turn they send in any project and seen by them alone
- Restarts no longer cut running chats off: on SIGTERM (`scripts/update.sh`) or `autostart.cmd restart` on
  Windows, running turns get `DRAIN_MINUTES` (default 5) to finish while the panel stays up and new prompts wait in
  their queue; a turn still running then continues in its session after the restart. `update.sh` adds a systemd
  drop-in with `KillMode=mixed` and `TimeoutStopSec=10min` for it
- ClickUp messages agents ask to send wait for the requesting user's approval: a card in the chat and in Approvals shows the
  workspace, the channel or person and the thread replied to, and the requester may change the text before sending.
  Agents can message a person privately (`to_user_id`), pick a thread with `clickup_list_threads`, find people with
  `clickup_find_people` and follow a request with `clickup_send_status`
- Docker: a `Dockerfile` and `compose.yaml` run Dalang in one container with the Codex and Claude Code CLIs, git and
  `gh`, as a user other than root, with the state and that user's home in volumes ("Install with Docker" in
  `docs/setup.md`)
- Docker: the image has Python 3 (`python3`, also as `python`, with `pip` and `venv`), for the scripts agents write
  and for Python projects
- Docker: the image has the PHP CLI (`php-cli`), so agents working on PHP projects can check the files they change
  with `php -l`

### Changed

- Home, the project sidebar, chat and Workspace now share navigation with the redesigned Git panel, editors,
  schedules, approvals, SSH hosts, dialogs and settings. Drag projects to reorder them.
- Email sign-in now separates requesting and entering a code. The token form includes a visibility toggle.
- Idle chats move to **Archived chats** after three hours. Daily cleanup permanently deletes eligible archived
  chats after more than ten idle days or when AI determines all requests are complete or explicitly cleared.
- A project's chats in the sidebar are listed newest activity first (their agents' turns count), not in the order
  they were made
- Users no longer have a role. The `dev` role is gone and every user may do what admins could: add and delete
  projects, manage users, accounts, database connections and SSH hosts, decide approvals,
  write in read-only projects from the panel, and use every `/mcp` tool. Downloading a file outside a chat's own
  folders by its path, which admins could, is now the owner's alone. What stays
  the owner's alone (the server's git setup, MCP servers, root terminals) is unchanged.
  `role` is gone from `/api/me`, `/api/users` and its `POST`/`PATCH` bodies
- The "Owner and admins" access level is gone. Projects that had it are now shared by name with the users who were
  admins at the upgrade; database connections, SSH hosts and SSH keys that had it are open to **everyone**: set them
  to Owner only if they should not be. The API refuses `access: "admin"`
- ClickUp is per user: everyone saves their own ClickUp token in Settings → MCP → ClickUp, their turns read as their
  own ClickUp user, and messages a chat asks to send wait for the approval of whoever sent the turn. "All users"
  (other users reading as the owner) is gone: without a token of their own a user gets no ClickUp tools. "Allow
  sending" stays the owner's switch, for everyone. The token saved before stays the owner's

### Removed

- The Code Memory integration and its indexing tools. Project memory and personal preferences remain available.

### Fixed

- Claude Code chats could stop mid-command and show as completed without an answer. Dalang now cancels cleanup
  when work resumes and reports a missing final reply as a failure.
- ClickUp messages tag people: a plain `@Full Name` of someone in the workspace is sent as a ClickUp mention
  (`[@Name](#user_mention#id)`, as ClickUp writes its own) instead of black text that notifies nobody. A name two
  people share, and one already written as a mention, are left as they are

- A Codex call of an MCP tool showed in the thread only as `mcp_tool_call`; it now shows the server and tool with its
  arguments, and opens to its result or error. Codex web searches and plans show their query and progress too
- Codex's notice that `--dangerously-bypass-hook-trust` is enabled, which it gives on every turn Dalang adds a hook
  to, no longer shows in the thread as an error
- With `GIT_FORGE=gitlab` set, creating a Merge Request for a `github.com` remote ran `glab` and failed with "none of
  the git remotes point to a known GitLab host" (and the other way round); the host name now decides, and
  `GIT_FORGE` only for a host whose name says neither
- `glab` printed a deprecation warning for `NO_PROMPT` in front of every error; Dalang now sets `GLAB_NO_PROMPT`
- A file an agent made for the person without a template (an export, a spreadsheet, a chart, a report) was written
  into the project and named only as a path, so it showed up in the project's changes and the chat offered no
  download. Agents are now told to make such files in the chat's own folder outside the project and to link them
  in the answer, which the chat turns into a download; ClickUp attachments can be taken from that folder too.
  The folder is in the state folder (`chat-files`), so the links still work after a restart or redeploy; links to
  templates filled in the earlier temp folder keep working, and a link to a Windows path (`D:\...`) is a download too
- On Node 22 and 24, a panel user's git identity could carry over into the owner's later git requests, so the
  owner's commits failed with "empty ident name"; each request now gets only its own git context
- Panel users other than the owner saw "Not a git repository" in the Changes tab of projects owned by another OS
  account: their own git config dropped the server's `safe.directory`, which is now passed on to them
- A Merge Request whose target branch was changed on GitHub or GitLab kept the old one in the panel (commits ahead,
  the description, syncing the base); the chat now follows the branch the forge says it goes into while it is open
- A Claude Code turn whose CLI did not exit after its answer, or whose CLI died while a program it started kept its
  output open, left the chat "running" for good; both now end by themselves
- A crash or reboot lost the prompt that was running; it now continues once in its session after the restart. A
  restart no longer runs a turn again that had just finished
- A chat a person stopped is no longer started again by a sub-agent's or Reviewer's late report: the report waits
  for the person's next prompt
- Several `create_conversation` calls at once could go over the limit of sub-agents
- Schedules fired on every tick during the hour that repeats when clocks go back

### Security

- The code editor could write into `.git` through another spelling of it on Windows (`.GIT`) or a symlink
- Database policy checks now catch restricted statements such as `COPY ... PROGRAM`, `pg_read_file`,
  `INTO OUTFILE` and `$where` even when written with comments, quoted names or escapes.
- Test connection sent the saved password to an SSH server whose key had changed; a changed key now has to be
  accepted first. Saved passwords of a database connection are kept only for the server they were saved for
- Sign-in codes: an email takes 20 wrong codes a day, and a used-up code keeps its cooldown
- A session of an owner email ends when the email leaves `LZVR_OWNER_EMAILS` or `LZVR_TOKEN` changes. Owners signed
  in by email sign in once more after this update
- Web Push is sent only to the browsers' push services (Chrome, Firefox, Safari, Edge), 10 subscriptions per user;
  a subscription stored for another address is removed
- `AUTH_BYPASS` is refused together with `TRUST_PROXY`; `TERMINAL_USER` may not be in docker, lxd, incus, disk or
  libvirt; the Reviewer gets read-only MCP tools; a token written into a remote's URL is no longer shown in the panel

## [0.1.0] - unreleased

First version: a self-hosted control room for the Codex CLI and Claude Code.

### Added

- Projects with parallel chats, each with its own agent session, draft and prompt queue; live view over SSE
- Optional worktree per chat on its own `dalang/<id>` branch
- Changes inspector: diffs, commit and push, hunks, stashes, conflicts, amend and undo, history graph, compare,
  cherry-pick, revert, tags, agent checkpoints, and Merge Requests through `gh` / `glab`
- Code editor with file tree, search, command palette and terminals
- Scheduled prompts (cron)
- Failover between your own Codex and Claude Code accounts on usage limits
- Email sign-in with one-time codes, users and roles, installable PWA and Web Push
- MCP gateway at `/mcp` for driving chats and sub-agents, ClickUp Chat history, and other MCP servers
- Code memory: a code graph per project, queried by agents through `/mcp`
- SQL editor for PostgreSQL, MySQL, MariaDB, SQLite, MongoDB and Redis, optionally through SSH tunnels
- SSH hosts for agents, with stored secrets encrypted with AES-256-GCM
- Dalang's own skills for chat agents, starting with diagram design

[Unreleased]: https://github.com/luzyver/lzvr-dalang/commits/master
