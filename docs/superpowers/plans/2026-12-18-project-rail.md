# Project Rail Implementation Plan

**Goal** — Implement the approved Dalang Project Rail mockup (A). Keep chat open when browsing a different project.

**Architecture** — Use the panel's existing signals, conversation family index and Git diff cache. Keep navigation local, preserve server permissions and retention, and use the existing mobile drawers and Settings index.

**Tech stack** — Preact, HTM, signals, CSS, Vitest and Playwright.

**Spec** — The desktop preview in this conversation, `dalang-a.png`, with a project rail, grouped chats, workspace sections and an expandable change review.

## Global constraints

No new dependencies or server writes for pins. Keep child agents under the main chat, including when they run in a different project. Preserve existing Git and project actions.

## Review focus

- Missing or removed project falls back to a visible one.
- Local calendar boundaries and archived pins cannot duplicate chat rows.
- Selecting a project leaves the open thread and draft intact.
- Opening Agents or Schedules from a shortcut must reveal the requested section.
- Mobile, collapsed and maximized views must retain a way back.

### 1. Navigation and pins

- [x] Test project selection, calendar groups and local pin storage in `test/panel-rail.test.ts`. Run `npm test -- test/panel-rail.test.ts` and confirm the missing behavior.
- [x] Implement `projectGroups` and `railProject` in `public/js/inbox.js`, preference actions in `store.js` and the navigation controls in `sidebar.js`. Update shell and sidebar styles. Verify with the same tests and compare the rail against the comp.

### 2. Workspace

- [x] Test simultaneous sections and targeted opening in the panel tests. Verify failure before implementing.
- [x] Change `inspector.js`, `git.js`, `agent-tree.js` and the panel CSS to present independent sections and inline review. Preserve existing full Git controls and dialog behavior.
- [x] Check the main shell, mobile drawers, hidden panels, shortcuts and drafts with intercepted Playwright fixtures. Run `npm test -- panel`, `npm run typecheck` and `git diff --check`. Leave the checkpoint uncommitted.
