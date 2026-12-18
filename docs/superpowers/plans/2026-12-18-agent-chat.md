# Agent chat implementation plan

**Goal** Implement the approved result, working and mobile views inside the existing project rail.

**Architecture** Keep the Preact thread event model and existing modal, queue and upload APIs. Group blocks by prompt for presentation. Only render progress supported by recorded events.

1. [x] Cover grouping, agent switches, timestamps and live plan updates in `test/thread-selection.test.ts`. Run `node node_modules/vitest/vitest.mjs run test/thread-selection.test.ts` before and after updating `public/js/stream.js` and the panel event filter in `src/event-view.ts` and `src/app.ts`.
2. [x] In `public/js/thread.js` render one response per prompt with a foldable history, read-only replay, inline diff and live activity. Keep event anchors, attachments, approval cards, notes and full step dialogs reachable.
3. [x] Connect prompt navigation, draft reuse, theme and temporary focus in `public/js/chat-view.js`, `public/app.js` and `public/js/store.js`. Move token and sandbox details into `public/js/composer.js`. Style the conversation, header and composer in the existing CSS files.
4. [x] Exercise the panel with intercepted screenshot fixtures in Chromium. Check narrow and wide layouts, history, replay, diff navigation, queue and saved drafts. Run the bounded Vitest suite, typecheck and whitespace checks. Leave changes uncommitted.
