<div align="center">

<img src="public/icon.svg" width="72" alt="">

# Dalang

**Run Codex CLI and Claude Code on your own machine.**<br>
Start a chat from your browser, follow the work live and review the changes from a desktop or phone.

[![CI](https://github.com/luzyver/lzvr-dalang/actions/workflows/ci.yml/badge.svg)](https://github.com/luzyver/lzvr-dalang/actions/workflows/ci.yml)
![Node.js 22.13 or newer](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Quick start](#quick-start) · [Screenshots](#screenshots) · [Architecture](#architecture) · [Deployment](docs/setup.md) · [HTTP & MCP](docs/integrations.md) · [Contributing](CONTRIBUTING.md)

[![Dalang desktop showing a pinned project chat, an inline code change and the Workspace panel](docs/screenshots/hero.png)](docs/screenshots/hero.png)

</div>

Dalang is a self-hosted web panel and HTTP/MCP gateway. Each chat has its own CLI session, model, prompt queue
and draft. Run parallel tasks in separate Git worktrees and switch between projects without losing your place.

## Quick start

Install [Node.js](https://nodejs.org/) 22.13 or newer, Git and at least one agent CLI (`codex` or `claude`).
Make sure the commands are on your `PATH`.

```sh
git clone https://github.com/luzyver/lzvr-dalang.git
cd lzvr-dalang
npm ci
cp .env.example .env
```

1. Set `LZVR_TOKEN` in `.env` to a private random value of at least 32 characters. Generate one with
   `openssl rand -hex 32`. Set `WORKSPACE_ROOT` to the absolute path of your projects directory.
   Leave `MAILER_URL` empty for token-only sign-in.
2. Run `npm run dev` and open [127.0.0.1:9876](http://127.0.0.1:9876). Sign in with your token.
3. Open **Settings → Agent accounts**, connect Codex or Claude Code, then add a project and select **New chat**.
   The chat appears in the list when you send the first message. Until then, reopening **New chat** in the same
   project restores your draft and attachments in that tab. Reloading the page or signing out clears them.
   **New chat in own worktree** creates the chat and its Git worktree immediately.

On Windows, see the [development workflow](CONTRIBUTING.md#development-workflow) for `run.cmd`.
For a server, follow the [VM](docs/setup.md#install-on-the-vm-no-docker) or [Docker](docs/setup.md#install-with-docker) guide.

> [!IMPORTANT]
> The main token grants owner access. Agents run on the host with the permissions of their CLI and sandbox.
> Review the [security model](docs/setup.md#security) before making the panel reachable over a network.

## Working with a chat

- **Find the next task.** Home shows running chats, unread replies and pending approvals across projects.
  Select the project name above the chat list to switch projects on desktop or mobile. The menu follows
  the sidebar order and marks the current project with a check. Drag projects in the sidebar to reorder them.
  Open [Project settings](docs/setup.md#users) to change the name,
  upload an icon, share access or adjust the sandbox.
- **Follow a run.** Inspect commands, edits, MCP calls and replies as they arrive. Expand an MCP step
  in the activity history to see its arguments and result. Queue another prompt, attach a file
  or schedule a recurring task. On mobile, open Approvals or Workspace while keeping your chat draft.
- **Preview files.** Choose **View** next to an attachment or file link to open a PDF, Office document,
  text, spreadsheet, presentation, ZIP or media file. Select an image thumbnail to enlarge it.
  [Supported formats and limits](docs/file-preview.md) apply only to previews. Downloads stay available.
- **Try a web app.** **Preview app** in the chat tools opens a dev server that runs next to Dalang, with no port or
  domain to set up. [What it needs](docs/setup.md#app-previews).
- **Review and publish.** Open **Review changes** to inspect a diff. Select the branch in Workspace to open
  Git, choose files or hunks, commit, push or create a merge request. The code editor and terminal use the
  chat's working directory.
- **Keep context.** Project memory, personal preferences and shared skills guide later turns. An optional
  read-only reviewer sends findings back to the chat for correction.
- **Connect tools.** Enable `MCP_INJECT=1` for built-in agent tools. Configure access to sub-agents,
  databases, SSH, ClickUp and Valid Workspace in the [integration guide](docs/integrations.md).

> [!NOTE]
> Idle chats move to Archive after **3 hours**. Daily cleanup can delete completed or cleared chats, or
> chats idle for more than **10 days**. Pin a chat to keep it and its sub-agents out of automatic cleanup.
> See [retention, pin migration and worktree safety](docs/design.md#chat-retention-and-pins) before upgrading.

## Screenshots

Select an image to open it at full resolution. All projects, requests and results shown here are fictional.

| Home · filter chats across projects | Approvals · inspect a pending SSH command |
|:---:|:---:|
| [![Home in light mode with chats, project shortcuts and account usage](docs/screenshots/light-mode.png)](docs/screenshots/light-mode.png) | [![Approval details with the host, command and decision controls](docs/screenshots/approvals.png)](docs/screenshots/approvals.png) |
| **Git · choose changes for a commit** | **Diff · compare changes side by side** |
| [![Git panel with branch controls, changed files and commit form](docs/screenshots/git.png)](docs/screenshots/git.png) | [![Split diff with individual hunk selection](docs/screenshots/diff.png)](docs/screenshots/diff.png) |
| **Code editor · edit a worktree** | **SQL editor · explore query results** |
| [![Code editor with file tree, tabs and TypeScript source](docs/screenshots/code-editor.png)](docs/screenshots/code-editor.png) | [![PostgreSQL schema, query and result grid](docs/screenshots/sql-editor.png)](docs/screenshots/sql-editor.png) |

<p align="center">
  <a href="docs/screenshots/mobile.png"><img src="docs/screenshots/mobile.png" width="600" alt="Mobile inbox with a pinned chat and a conversation with bottom navigation"></a>
</p>

[Install Dalang on your phone](docs/setup.md#mobile-access-and-notifications) for quick access and Web Push notifications.
[Refresh the screenshots](CONTRIBUTING.md#readme-screenshots) using the local fixtures.

## Architecture

![Gateway, queues, agent sessions, context, review and connected tools](docs/diagrams/overview.svg)

The Fastify gateway stores queues and events in SQLite and streams updates to the Preact panel.
The dispatcher runs the selected CLI in a project folder or worktree. If an account hits a usage limit,
the turn can resume on another account of the same backend. Managed restarts drain running turns and
queue interrupted work for recovery.

The [design guide](docs/design.md) covers execution, context, review, permissions and recovery in detail.

## Documentation

| Guide | Topics |
| --- | --- |
| [Setup](docs/setup.md) | Deployment, updates, email sign-in, account tokens, Git credentials and security |
| [Integrations](docs/integrations.md) | HTTP API, MCP, sub-agents, ClickUp, Valid Workspace, databases and SSH |
| [Panel workflows](docs/design.md#panel-workflows) | Worktrees, conflicts, checkpoints, shortcuts, terminals and schedules |
| [Contributing](CONTRIBUTING.md) | Local development, checks, screenshots and contribution conventions |
| [Security](SECURITY.md) · [Changelog](CHANGELOG.md) | Private vulnerability reports and release notes |

## License

[MIT](LICENSE) © 𝙻𝚄𝚉𝚈𝚅𝙴𝚁. The [browser libraries and fonts](public/vendor/README.md),
[icons](public/icons/LICENSE) and [diagram-design skill](skills/diagram-design/LICENSE) retain their own licenses.
