// Messages one chat wants to send another (via MCP), database writes agents ask for on "write with approval"
// connections of the SQL editor, commands agents ask for on SSH hosts that need approval, and ClickUp actions requested on your behalf wait here until a human decides. Shown as cards in the chat concerned and all together
// in the Approvals view.
import { approvalQueue, matchesApproval, sources } from './approval-queue.js';
import { copyText } from './code.js';
import { clock, dateTime } from './format.js';
import { useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html } from './lib.js';
import { api } from './api.js';
import { AsyncButton, Empty, Icon } from './ui.js';
import { Skeleton } from './loading.js';
import { approvalErrors, approvals, approvalsPending, clickupApprovals, workspaceApprovals, workspaceApprovalError, refreshWorkspaceApprovals, dbApprovals, findConv, sshApprovals, guarded, loadProjects, openChat, refreshApprovals, toast, toggleSidebar } from './store.js';

const size = (n) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

const chatName = (id) => {
  const f = findConv(id);
  return f ? `${f.project.name} / ${f.conv.title || 'New chat'}` : `chat ${id.slice(0, 8)}`;
};

export function ApprovalCard({ a, showTarget }) {
  const decide = (verb) => guarded(async () => { await api(`/api/approvals/${a.id}/${verb}`, { method: 'POST' }); await refreshApprovals(); });
  return html`<div class="card approval">
    <div class="card-icon"><${Icon} name="shield-check" /></div>
    <div class="card-body">
      <strong>${chatName(a.from_conv)} wants to message ${showTarget ? html`<button class="request-link" onClick=${() => openChat(a.to_conv)}>${chatName(a.to_conv)}</button>` : 'this chat'}</strong>
      <div class="card-text">${a.prompt}</div>
      <div class="card-actions">
        <${AsyncButton} class="btn primary sm" icon="check" onClick=${decide('approve')}>Approve<//>
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('reject')}>Reject<//>
      </div>
    </div>
  </div>`;
}

/** A script an agent wants to run with writes allowed; Approve runs it right away, as the agent wrote it. */
export function DbApprovalCard({ a, showChat }) {
  const decide = (verb) => guarded(async () => {
    const r = await api(`/api/db/approvals/${a.id}/${verb}`, { method: 'POST' });
    if (verb === 'approve') {
      if (r.status === 'approved') toast(`Ran it: ${r.outcome.split('\n').join(', ')}`, 'ok');
      else if (r.status === 'unknown') toast(r.outcome, 'err');
      else toast(`It failed: ${r.outcome}`, 'err');
    }
    await refreshApprovals();
  });
  return html`<div class="card approval">
    <div class="card-icon"><${Icon} name="database" /></div>
    <div class="card-body">
      <strong>${a.who || 'An agent'} wants to write on <span class="mono">${a.conn}</span>${a.database && html` · <span class="mono">${a.database}</span>`}
        ${showChat && a.conv && html` from <button class="request-link" onClick=${() => openChat(a.conv)}>${chatName(a.conv)}</button>`}</strong>
      ${a.unsafe?.map((u) => html`<div class="sql-warning small"><${Icon} name="triangle-alert" /><span><strong>${u}</strong>: it changes every row of the table.</span></div>`)}
      <pre class="card-text mono">${a.sql}</pre>
      ${a.status !== 'pending' ? html`<p class="sql-warning">${a.status === 'executing'
        ? 'Execution in progress. This request cannot run twice.'
        : a.outcome}</p>
      ${a.status === 'unknown' && html`<span class="dim small">Dismiss closes this request without running it again. Its outcome remains uncertain.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('dismiss')}>Dismiss<//>
      </div>`}` : html`<span class="dim small">Approval backs up affected rows and runs the script as written. The result goes back to the chat.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn primary sm" icon="check" onClick=${decide('approve')}>Approve and run<//>
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('reject')}>Reject<//>
      </div>`}

    </div>
  </div>`;
}

/** A command an agent wants to run on an SSH host; Approve runs it right away, as the agent wrote it. */
export function SshApprovalCard({ a, showChat }) {
  const decide = (verb) => guarded(async () => {
    const r = await api(`/api/ssh/approvals/${a.id}/${verb}`, { method: 'POST' });
    if (verb === 'approve') toast(r.status === 'approved' ? `Ran it: ${r.outcome.split('\n')[0]}` : `It could not run: ${r.outcome}`, r.status === 'approved' ? 'ok' : 'err');
    await refreshApprovals();
  });
  return html`<div class="card approval">
    <div class="card-icon"><${Icon} name="terminal" /></div>
    <div class="card-body">
      <strong>${a.who || 'An agent'} wants to run a command on <span class="mono">${a.host}</span>${a.sudo && html` <span class="warn">as root (sudo)</span>`}
        ${showChat && a.conv && html` from <button class="request-link" onClick=${() => openChat(a.conv)}>${chatName(a.conv)}</button>`}</strong>
      ${a.dangerous?.map((d) => html`<div class="sql-warning small"><${Icon} name="triangle-alert" /><span>Held: <strong>${d}</strong></span></div>`)}
      <pre class="card-text mono">${a.command}</pre>
      ${a.status !== 'pending' ? html`<p class="sql-warning">${a.status === 'executing'
        ? 'Execution in progress. This request cannot run twice.'
        : a.outcome}</p>
      ${a.status === 'unknown' && html`<span class="dim small">Dismiss closes this request without running it again. Its outcome remains uncertain.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('dismiss')}>Dismiss<//>
      </div>`}` : html`<span class="dim small">Approval runs this command immediately with a ${Math.round(a.timeoutMs / 1000)} s timeout. The output goes back to the chat.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn primary sm" icon="check" onClick=${decide('approve')}>Approve and run<//>
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('reject')}>Reject<//>
      </div>`}

    </div>
  </div>`;
}

/** Where a ClickUp message goes, in words: workspace, channel or person, and the thread it replies in. */
function ClickUpWhere({ d }) {
  return html`<div class="small">
    <div><span class="dim">Workspace</span> ${d.workspace}</div>
    <div><span class="dim">${d.to_user ? 'Private to' : 'Channel'}</span> <strong>${d.to_user ? d.to_user.name : d.channel}</strong></div>
    ${d.post && html`<div><span class="dim">New ${d.post.kind} post</span> <strong>${d.post.title}</strong></div>`}
    ${d.reply_to && html`<div><span class="dim">Reply in thread</span> ${d.thread
      ? html`${d.thread.author}, ${d.thread.date} ${d.thread.time}: <em>${d.thread.preview}</em>`
      : html`<span class="mono">${d.reply_to}</span> (an older message)`}</div>`}
  </div>`;
}

const workspaceLabel = key => key.replaceAll('_', ' ').replace(/\bids?\b/g, word => word === 'ids' ? 'IDs' : 'ID').replace(/^./, c => c.toUpperCase());

const WORKSPACE_PREVIEW_ROWS = 6;

// Count all leaf fields, but only build labels and rows for the visible preview.
function workspacePreview({ tool, args }, body) {
  const details = [];
  let remaining = 0;
  function visit(value, label) {
    if (value !== null && typeof value === 'object') {
      const list = Array.isArray(value);
      const keys = list ? null : Object.keys(value);
      const size = list ? value.length : keys.length;
      for (let i = 0; i < size; i++) {
        const key = list ? i : keys[i];
        const child = details.length === WORKSPACE_PREVIEW_ROWS ? '' :
          list ? `${label} [${i + 1}]` : `${label} / ${workspaceLabel(key)}`;
        visit(value[key], child);
      }
      if (size) return;
      value = list ? 'Empty list' : 'Empty object';
    }
    if (details.length === WORKSPACE_PREVIEW_ROWS) remaining++;
    else details.push({ label, value: value === '' ? 'Empty text' : String(value) });
  }
  // A long mention list must never push the message destination out of the preview.
  const pinStream = tool === 'post_message' && Object.hasOwn(args, 'stream_id');
  if (pinStream) visit(args.stream_id, 'Stream ID');
  for (const key of Object.keys(args)) {
    if (pinStream && key === 'stream_id') continue;
    if (key !== body && key !== 'idempotency_key') visit(args[key], workspaceLabel(key));
  }
  return { details, remaining };
}

function WorkspaceRunCard({ a }) {
  const decide = verb => guarded(async () => {
    const result = await api(`/api/valid-workspace/approvals/inbound/${a.id}/${verb}`, { method: 'POST' });
    await refreshWorkspaceApprovals();
    if (result.conversation_id) {
      await loadProjects();
      openChat(result.conversation_id);
    }
  });
  return html`<div class="card approval">
    <div class="card-icon"><${Icon} name="shield-check" /></div>
    <div class="card-body">
      <strong>Workspace requests a new chat in ${a.project}</strong>
      <div class="card-text dim small">${a.project_path}<br /><span class="mono">${a.project_id}</span></div>
      <div class="card-text workspace-message">${a.prompt}</div>
      ${a.thread_root_id && html`<div class="card-text workspace-message">Stream ID ${a.stream_id}<br />Thread root ID ${a.thread_root_id}<br />Automatic replies are off.</div>`}
      <span class="dim small">This prompt will run as you with the project's permissions and your connected tools. The token holder can read the first answer.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn primary sm" icon="check" onClick=${decide('approve')}>Approve and run<//>
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('reject')}>Reject<//>
      </div>
    </div>
  </div>`;
}

/** The exact, immutable request remains available under Technical details. */
export function WorkspaceApprovalCard({ a, showChat }) {
  if (a.inbound) return html`<${WorkspaceRunCard} a=${a} />`;
  const args = a.args;
  const body = a.tool === 'post_message' && ['body_md', 'message'].find(key => typeof args[key] === 'string');
  const action = {
    title: workspaceLabel(a.tool),
    message: body ? args[body] : undefined,
    ...workspacePreview(a, body),
  };
  return html`<${ChangeCard} a=${{ ...a, action }} showChat=${showChat} workspace />`;
}

function ChangeCard({ a, showChat, workspace = false }) {
  const message = workspace && a.tool === 'post_message';
  const service = workspace ? 'Valid Workspace' : 'ClickUp';
  const provider = workspace ? 'valid-workspace' : 'clickup';
  const decide = (verb) => guarded(async () => {
    const r = await api(`/api/${provider}/approvals/${a.id}/${verb}`, { method: 'POST' });
    if (verb === 'approve') toast(r.status === 'sent' ? `Done in ${service}` : `It may not have been done: ${r.outcome}`, r.status === 'sent' ? 'ok' : 'err');
    await refreshApprovals();
  });
  const pending = a.status === 'pending';
  return html`<div class="card approval">
    <div class="card-icon"><${Icon} name=${message ? 'message-square' : 'circle-check'} /></div>
    <div class="card-body">
      <strong>${a.who || 'An agent'} wants to ${message ? 'send a Valid Workspace message' : `change ${service}`} as you
        ${showChat && a.conv && html` from <button class="request-link" onClick=${() => openChat(a.conv)}>${chatName(a.conv)}</button>`}</strong>
      ${!message && html`<div>${a.action.title}${a.action.url && html` <a class="small" href=${a.action.url} target="_blank" rel="noopener">open</a>`}</div>`}
      ${a.action.details.length > 0 && html`<div class=${workspace ? 'small workspace-preview' : 'small'}>
        ${a.action.details.map((d) => html`<div><span class="dim">${d.label}</span> <span style="white-space: pre-wrap; overflow-wrap: anywhere">${d.value}</span></div>`)}
      </div>`}
      ${a.action.message !== undefined && html`<div class="card-text workspace-message">${a.action.message || 'Empty message'}</div>`}
      ${workspace && html`<details class="workspace-details small">
        <summary>Technical details${a.action.remaining > 0 && ` (${a.action.remaining} more ${a.action.remaining === 1 ? 'item' : 'items'})`}</summary>
        <div class="mono">${a.tool}</div>
        <pre class="card-text mono">${JSON.stringify(a.args, null, 2)}</pre>
      </details>`}
      ${!pending ? html`<p class="sql-warning">${a.status === 'sending' ? 'Being done now. It cannot be done twice.' : a.outcome}</p>
      ${a.status === 'unknown' && html`<span class="dim small">Dismiss closes this request without doing it again. Check ${service} for whether it was done.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('dismiss')}>Dismiss<//>
      </div>`}` : html`<span class="dim small">${message ? 'Approve sends this message once using your account.' : 'Approve runs this action once using your account.'} Everyone with access to the chat can see the result.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn primary sm" icon="check" onClick=${decide('approve')}>${message ? 'Approve and send' : 'Approve'}<//>
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('reject')}>Reject<//>
      </div>`}
    </div>
  </div>`;
}

/**
 * A ClickUp message an agent wants to send as you (each user sees only their own); you may change the text, then
 * Approve sends it. A change (a.action) has a card of its own.
 */
export function ClickUpApprovalCard(props) {
  return props.a.action ? html`<${ChangeCard} ...${props} />` : html`<${ClickUpMessageCard} ...${props} />`;
}

function ClickUpMessageCard({ a, showChat }) {
  const [text, setText] = useState(a.content);
  const decide = (verb) => guarded(async () => {
    const r = await api(`/api/clickup/approvals/${a.id}/${verb}`, { method: 'POST', ...(verb === 'approve' && { body: { content: text } }) });
    if (verb === 'approve') toast(r.status === 'sent' ? 'Sent to ClickUp' : `It may not have been sent: ${r.outcome}`, r.status === 'sent' ? 'ok' : 'err');
    await refreshApprovals();
  });
  const pending = a.status === 'pending';
  return html`<div class="card approval">
    <div class="card-icon"><${Icon} name="message-square" /></div>
    <div class="card-body">
      <strong>${a.who || 'An agent'} wants to send a ClickUp message as you
        ${showChat && a.conv && html` from <button class="request-link" onClick=${() => openChat(a.conv)}>${chatName(a.conv)}</button>`}</strong>
      <${ClickUpWhere} d=${a.dest} />
      ${a.files?.length > 0 && html`<div class="small">
        <div><span class="dim">Files</span> ${a.files.map((f) => `${f.name} (${size(f.size)})`).join(', ')}</div>
        ${a.task
          ? html`<div><span class="dim">Uploaded to task</span> <a href=${a.task.url} target="_blank" rel="noopener">${a.task.name}</a>, linked at the end of the message</div>`
          : html`<div class="dim">${a.dest.post ? 'Sent as the first reply in the post\'s thread' : 'Sent in the message itself'}</div>`}
      </div>`}
      ${pending
        ? html`<textarea rows="4" value=${text} aria-label="Message text" onInput=${(e) => setText(e.currentTarget.value)}></textarea>`
        : html`<div class="card-text">${a.content}</div>`}
      ${!pending ? html`<p class="sql-warning">${a.status === 'sending' ? 'Sending now. It cannot be sent twice.' : a.outcome}</p>
      ${a.status === 'unknown' && html`<span class="dim small">Dismiss closes this request without sending it again. Check ClickUp for whether it arrived.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('dismiss')}>Dismiss<//>
      </div>`}` : html`<span class="dim small">Approve sends it now as you${text.trim() !== a.content ? ', with your changes' : ''}; others see it at once. The outcome goes back to the chat.</span>
      <div class="card-actions">
        <${AsyncButton} class="btn primary sm" icon="check" disabled=${!text.trim()} onClick=${decide('approve')}>Approve and send<//>
        <${AsyncButton} class="btn sm" icon="x" onClick=${decide('reject')}>Reject<//>
      </div>`}
    </div>
  </div>`;
}

const cards = {
  chat: ApprovalCard, db: DbApprovalCard, ssh: SshApprovalCard,
  workspace: WorkspaceApprovalCard, clickup: ClickUpApprovalCard,
};

const states = { executing: 'Running', sending: 'Sending', unknown: 'Outcome unknown' };

const requestGroups = () => ({
  chat: approvals.value, db: dbApprovals.value, ssh: sshApprovals.value,
  workspace: workspaceApprovals.value, clickup: clickupApprovals.value,
});

export function chatRequests(id) {
  const groups = requestGroups();
  for (const source of Object.keys(groups)) {
    groups[source] = groups[source].filter(a => (source === 'chat' ? a.to_conv : a.conv) === id);
  }
  return approvalQueue(groups, chatName).reverse();
}

function RequestByline({ row, inline }) {
  const { source, a, time } = row;
  const { label, icon } = sources[source];
  return html`<div class="request-byline">
    <span class="request-source"><${Icon} name=${icon} />${label}</span>
    ${time != null && html`<span title=${dateTime(time)}>${inline ? clock(time) : dateTime(time)}</span>`}
    <span class="request-status" data-status=${a.status}>${states[a.status] || (inline ? 'Needs approval' : 'Pending')}</span>
  </div>`;
}

// Reuse the decision controls and exact payload shown in the Approvals inbox.
export function ChatRequest({ row }) {
  const { source, a } = row;
  const Card = cards[source];
  const code = source === 'db' ? a.sql : source === 'ssh' ? a.command : null;
  const copy = source === 'db' ? 'Copy SQL' : 'Copy command';
  return html`<article class="chat-request" data-source=${source} aria-label=${row.title}>
    <header><${RequestByline} row=${row} inline />
      ${code && html`<button class="icon-btn sm" title=${copy} aria-label=${copy} onClick=${() => copyText(code)}><${Icon} name="copy" /></button>`}
    </header>
    <${Card} a=${a} />
  </article>`;
}

function RequestRow({ row, active, select }) {
  const { a, source, target, preview, time, warning } = row;
  const { label, icon } = sources[source];
  return html`<button class="request-row" data-source=${source} aria-current=${active ? 'true' : undefined}
    onClick=${() => select(row.key)}>
    <span class="request-source"><${Icon} name=${icon} />${label}</span>
    <span class="request-meta">
      ${warning && html`<span class="warn" role="img" aria-label="Warning"><${Icon} name="triangle-alert" /></span>`}
      ${states[a.status] || clock(time)}
    </span>
    <strong>${target || row.title}</strong>
    <span class="request-snippet">${preview || row.title}</span>
    <span class="request-review">Review<${Icon} name="chevron-right" class="tiny" /></span>
  </button>`;
}

function RequestDetail({ row, active }) {
  // Mount on first review and keep drafts, disclosures and in-flight actions with their request.
  const opened = useRef(false);
  if (active) opened.current = true;
  if (!opened.current) return null;
  const { a, source, title } = row;
  const Card = cards[source];
  return html`<article hidden=${!active} class="request-detail" data-source=${source} aria-label=${title}>
    <div class="request-paper">
      <${RequestByline} row=${row} />
      <h2 tabindex="-1">${title}</h2>
      <${Card} a=${a} showTarget showChat />
    </div>
  </article>`;
}

function WorkspaceIssue({ issue, cached }) {
  return html`<div class="requests-issue" role="status">
    <${Icon} name="triangle-alert" />
    <span>${issue === 'denied' ? 'Valid Workspace access denied. Check your Dalang credentials.'
      : cached ? 'Could not refresh Valid Workspace. Showing the last known requests.' : 'Could not load Valid Workspace approvals.'}</span>
    ${issue !== 'denied' && html`<${AsyncButton} class="btn sm" onClick=${() => refreshWorkspaceApprovals()}>Try again<//>`}
  </div>`;
}

export function ApprovalsView() {
  const [source, setSource] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const root = useRef(null);
  const issue = workspaceApprovalError.value;
  const failed = approvalErrors.value;
  const incomplete = !!issue || failed.length > 0;
  const groups = requestGroups();
  const rows = approvalQueue(groups, chatName);
  const visible = rows.filter(row => matchesApproval(row, source, query));
  const loading = approvalsPending.value && !rows.length;
  const current = selected === null ? visible[0] : visible.find(row => row.key === selected);
  // Never silently substitute a new decision under the pointer when a request disappears.
  useLayoutEffect(() => {
    if (selected === null && current) setSelected(current.key);
    if (!current) setExpanded(false);
    if (!rows.length) setSelected(null);
  }, [current?.key, rows.length, selected]);

  function filter(type, text) {
    setSource(type);
    setQuery(text);
    setSelected(null);
    setExpanded(false);
  }

  function select(key) {
    setSelected(key);
    setExpanded(true);
    requestAnimationFrame(() => root.current?.querySelector('.request-detail:not([hidden]) h2')?.focus({ preventScroll: true }));
  }

  function back() {
    setExpanded(false);
    requestAnimationFrame(() => root.current?.querySelector('[aria-current="true"]')?.focus());
  }

  return html`<main class="main approvals-page" ref=${root}>
    <header class="chat-head">
      <button class="icon-btn sidebar-toggle" aria-label="Show sidebar" onClick=${toggleSidebar}><${Icon} name="panel-left" /></button>
      <h1 class="crumb-title">Approvals</h1>
      ${!!rows.length && html`<span class="requests-count">${rows.length}</span>`}
      <div class="spacer"></div>
      <${AsyncButton} class="icon-btn" title="Refresh approvals" icon="refresh-cw" disabled=${loading} onClick=${() => refreshApprovals()} />
    </header>
    ${issue && html`<${WorkspaceIssue} issue=${issue} cached=${groups.workspace.length > 0} />`}
    ${!!failed.length && html`<div class="requests-issue" role="status">
      <${Icon} name="triangle-alert" />
      <span>Could not refresh ${failed.map(key => sources[key].label).join(', ')}. Requests may be missing or out of date.</span>
      <${AsyncButton} class="btn sm" onClick=${() => refreshApprovals()}>Try again<//>
    </div>`}
    ${loading ? html`<${Skeleton} kind="approvals" rows=${5} label="Loading approvals" />`
      : !rows.length ? html`<div class="requests-empty"><${Empty} icon=${incomplete ? 'inbox' : 'shield-check'}
        title=${incomplete ? 'No other requests' : 'Nothing waiting'}>
        ${incomplete ? 'Some requests may be unavailable.' : 'New requests will appear here and in the related chat.'}<//></div>`
      : html`<div class="requests-layout" data-open=${!!(current && expanded)}>
        <section class="requests-queue" aria-label="Approval requests">
          <div class="requests-tools">
            <label><${Icon} name="search" /><input type="search" aria-label="Search requests" placeholder="Search requests"
              value=${query} onInput=${e => filter(source, e.currentTarget.value)} /></label>
            <select aria-label="Filter by source" value=${source} onChange=${e => filter(e.currentTarget.value, query)}>
              <option value="">All sources</option>
              ${Object.entries(sources).map(([key, item]) => html`<option key=${key} value=${key}>${item.label} (${groups[key].length})</option>`)}
            </select>
          </div>
          <div class="requests-list">
            ${visible.map(row => html`<${RequestRow} key=${row.key} row=${row} active=${current === row} select=${select} />`)}
            ${!visible.length && html`<${Empty} icon="search" title="No matching requests">
              <button class="btn ghost" onClick=${() => filter('', '')}>Clear filters</button><//>`}
          </div>
        </section>
        <section class="requests-reader" aria-label="Request details">
          <button class="btn ghost requests-back" onClick=${back}><${Icon} name="chevron-left" />Back to requests</button>
          ${rows.map(row => html`<${RequestDetail} key=${row.key} row=${row} active=${row === current} />`)}
          ${!current && html`<div class="requests-empty"><${Empty} icon="inbox"
            title=${visible.length ? 'Select a request to review' : 'No request selected'} /></div>`}
        </section>
      </div>`}
  </main>`;
}
