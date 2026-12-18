// Reuse the content's layout classes so padding, wrapping and breakpoints stay in sync.
import { html } from './lib.js';

const repeat = (count, row) => Array.from({ length: count }, (_, i) => row(i));
const size = value => typeof value === 'number' ? value + 'px' : value;
const bar = (width, height, radius) => html`<i class="sk-bar" style=${{ width: size(width), height: size(height), borderRadius: size(radius) }}></i>`;
const title = i => bar(['66%', '84%', '49%', '73%'][i % 4]);
const icon = size => bar(size, size, '25%');
const copy = i => html`<span class="ov-copy"><strong>${title(i)}</strong><span>${bar('44%')}</span></span>`;
const status = label => ({ role: 'status', 'aria-label': label, 'aria-busy': 'true' });

function Overview({ kind, rows, label }) {
  const chat = kind === 'activity';
  return html`<ul class="ov-list skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<li aria-hidden="true" class=${kind === 'projects' ? 'ov-project' : undefined}>
      ${kind === 'accounts' ? html`<div class="ov-row">${copy(i)}${bar(45)}<span class="meter"></span></div>`
        : html`<div class=${chat ? 'ov-row ov-chat' : 'ov-row'}>
            ${chat ? html`<span class="ov-symbol">${icon(32)}</span>` : html`<span class="project-mark">${icon(36)}</span>`}
            ${copy(i)}
            ${chat ? html`<span class="ov-time">${bar(28)}</span>` : icon(16)}
          </div>`}
      ${kind === 'projects' && html`<span class="icon-btn">${icon(16)}</span>`}
    </li>`)}
  </ul>`;
}

function ChatIndex({ rows, label }) {
  return html`<div class="project-group skeleton" ...${status(label)}>
    <div class="group-bar"><div class="group-head">${bar(52)}<span class="spacer"></span>${icon(10)}</div></div>
    <div class="chats flat">${repeat(rows, i => html`<div class="chat-row"><div class="chat">
      ${icon(15)}<span class="chat-title">${title(i)}</span>${bar(20, 8)}
    </div></div>`)}</div>
  </div>`;
}

function Hosts({ rows, label }) {
  return html`<div class="ssh-toolbar skeleton" ...${status(label)}>${bar('min(190px,54%)', 46, 10)}${bar('min(110px,38%)')}</div>
    <div class="ssh-workspace skeleton" aria-hidden="true">
      <div class="ssh-directory">
        <div class="ssh-find">${bar('100%', 41, 10)}</div>
        <div class="ssh-list">${repeat(rows, i => html`<div class="ssh-item">
          <span class="ssh-item-top"><strong>${bar([92, 68, 110][i % 3])}</strong>${bar(34, 9)}</span>
          <span class="ssh-item-id">${icon(13)}${bar('45%')}</span>
        </div>`)}</div>
      </div>
      <div class="ssh-detail">
        <header class="ssh-title"><div><h1>${bar(160)}</h1><div class="mono small">${bar(206)}</div></div>${bar(120, 36, 9)}</header>
        <section class="ssh-overview">
          <div class="ssh-trust"><span>${icon(16)}${bar(132)}</span>${bar('55%')}</div>
          <dl class="ssh-facts">${repeat(3, i => html`<div><dt>${title(i)}</dt><dd>${bar('48%')}</dd></div>`)}</dl>
        </section>
        <section class="ssh-block"><div class="ssh-log-tools">${bar(146, 14)}${bar(82, 32, 9)}</div>
          <${Skeleton} kind="log" rows=${3} /></section>
      </div>
    </div>`;
}

function Diff({ rows, label, mode }) {
  const split = mode === 'split';
  const number = () => html`<td class="no">${bar(13, 8)}</td>`;
  const source = i => html`<td class="src">${title(i)}</td>`;
  return html`<div class="diff-scroll skeleton sk-diff" ...${status(label)}>
    <table class=${split ? 'lines split' : 'lines'} aria-hidden="true">
      <colgroup><col class="no" />${split && html`<col />`}<col class="no" /><col /></colgroup>
      <tbody><tr class="hunk"><td colspan=${split ? 4 : 3}>${bar('32%')}</td></tr>
        ${repeat(rows, i => html`<tr>${number()}${split && source(i)}${number()}${source(i)}</tr>`)}
      </tbody>
    </table>
  </div>`;
}

function Settings({ kind, rows, label }) {
  const fields = html`<div class="model-fields">${repeat(rows, i => html`<div class="field">
    ${bar(i % 2 ? '38%' : '25%')}${bar('100%', 42, 10)}
  </div>`)}</div>`;
  if (kind === 'providers') return html`<div class="provider-pair skeleton" ...${status(label)}>
    ${repeat(2, () => html`<section class="model-defaults"><h2>${icon(18)}${bar(84)}</h2>${fields}</section>`)}
  </div>`;
  if (kind === 'resources') return html`<div class="resource-layout skeleton" ...${status(label)}>
    <section class="resource-list"><div class="resource-heading">${bar(104, 14)}</div>
      <${Skeleton} kind="compact" rows=${rows} /></section>
    <div class="skill-editor"><div class="resource-heading">${bar(132, 14)}</div>${fields}</div>
  </div>`;
  return html`<section class="form-section skeleton sk-form" ...${status(label)}>
    <header><h2>${bar('57%')}</h2><p>${bar('94%')} ${bar('58%')}</p></header>
    ${fields}
  </section>`;
}

function Records({ kind, rows, label }) {
  if (kind === 'stashes') return html`<div class="skeleton" ...${status(label)}>
    <div class="stash-summary"><strong>${bar(110)}</strong>${bar('32%')}</div>
    ${repeat(rows, i => html`<div class="stash"><div class="stash-row">
      <div class="stash-title">${icon(12)}<span class="stash-msg">${title(i)}</span><span class="dim small">${bar(148)}</span></div>
      ${bar(62, 28, 7)}${bar(38, 28, 7)}${icon(15)}
    </div></div>`)}
  </div>`;
  if (kind === 'files') return html`<div class="change-files skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="change-entry">${icon(16)}<span class="file-label">
      <span>${title(i)}</span><small>${bar('36%')}</small></span>${bar(40, 9)}</div>`)}
  </div>`;
  return html`<div class="schedule-list skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="sched">
      <div class="sched-time">${bar(56)}${bar(66, 22)}${bar(74)}</div>
      <div class="sched-top">${bar('40%', 14)}<div class="sched-controls">${bar(34, 20, 12)}${icon(18)}</div></div>
      <div class="sched-prompt">${title(i)}</div>
      <div class="sched-bottom">${bar('46%')}${bar(86, 32, 8)}</div>
    </div>`)}
  </div>`;
}

function ApprovalInbox({ rows, label }) {
  return html`<div class="requests-layout skeleton" ...${status(label)}>
    <div class="requests-queue">
      <div class="requests-tools">${bar('100%', 38, 9)}${bar('100%', 38, 9)}</div>
      <div class="requests-list">${repeat(rows, i => html`<div class="request-row">
        <span class="request-source">${icon(16)}${bar(68)}</span><span class="request-meta">${bar(46)}</span>
        <strong>${title(i)}</strong><span class="request-snippet">${title(i + 1)}</span>
      </div>`)}</div>
    </div>
    <div class="requests-reader"><div class="request-detail"><div class="request-paper">
      <div class="request-byline">${icon(16)}${bar(80)}<span class="request-status">${bar(64)}</span></div>
      <h2>${bar('48%', 20)}</h2><div class="card-body">
        <strong>${title(1)}</strong><div class="card-text">${title(0)}<br />${title(2)}</div>
        <span>${title(3)}</span><div class="card-actions">${bar(138, 40, 9)}${bar(90, 40, 9)}</div>
      </div>
    </div></div></div>
  </div>`;
}

function Thread({ label }) {
  return html`<div class="sk-chat skeleton" ...${status(label)}>
    ${repeat(2, i => html`<div class="msg user" aria-hidden="true">
      <div class="bubble" style=${{ width: i ? '44%' : '65%' }}>${bar('93%')}</div>
      <div class="msg-meta">${bar(47)}${bar(34)}<span class="prompt-avatar"></span></div>
    </div>
    <section class="msg agent" aria-hidden="true">
      <div class="response-head"><span class="agent-mark"></span>${bar(62)}${bar(36, 9)}<div class="spacer"></div>${bar(76, 10)}</div>
      <div>${bar('94%')}<br />${bar(i ? '49%' : '76%')}</div>
      <div class="msg-actions">${bar(48, 10)}${bar(54, 10)}</div>
    </section>`)}
  </div>`;
}

function Log({ rows, label, kind }) {
  if (kind === 'log') return html`<div class="ssh-log skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="ssh-log-row"><span>${icon(16)}</span>
      <div><code>${title(i)}</code><div class="dim small">${bar('38%')}</div></div><span>${bar(40)}</span></div>`)}
  </div>`;
  return html`<div class="sql-log skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="sql-log-item"><div class="small dim row">${icon(14)}${bar('65%')}</div>
      <pre class="mono">${title(i)}</pre></div>`)}
  </div>`;
}

function Users({ rows, label }) {
  return html`<div class="table-wrap skeleton" ...${status(label)}><table class="users">
    <thead><tr><th>Name</th><th>Email</th><th></th></tr></thead>
    <tbody>${repeat(rows, i => html`<tr><td>${bar([74, 92, 64][i % 3])}</td>
      <td>${bar('100%', 41, 10)}</td><td class="actions">${bar(92)} ${icon(16)}</td></tr>`)}</tbody>
  </table></div>`;
}

function AccountList({ rows, label }) {
  return html`<div class="account-list skeleton" ...${status(label)}>
    ${repeat(rows, () => html`<section class="account"><div class="account-head">
      ${bar(32, 18, 12)}${bar('35%')}${bar(42, 19, 10)}<div class="spacer"></div>${icon(16)}
    </div><div class="meters">${bar('95%', 6)}${bar('80%', 6)}</div></section>`)}
  </div>`;
}

function History({ rows, label, kind, mode }) {
  if (kind === 'commit') return html`<div class="commit-head skeleton" ...${status(label)}>
      <div class="commit-subject">${bar('58%')}</div><div class="commit-meta">${bar('36%')}</div>
    </div>
    <div class="commit-split commit-changes">
      <div class="commit-files"><${Skeleton} kind="files" rows=${6} label="Loading files" /></div>
      <div class="commit-diff"><div class="commit-diff-path mono"><${Skeleton} kind="line" /></div>
        <${Skeleton} kind="diff" mode=${mode} rows=${12} label="Loading diff" /></div>
    </div>`;
  if (kind === 'memory') return html`<div class="skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="memory-entry"><div class="memory-text">${title(i)}</div>
      <div class="row wrap memory-meta"><span>${bar(128)}</span>${bar(46, 12)}${bar(48, 12)}</div></div>`)}
  </div>`;
  return html`<div class="branch-find commit-filter skeleton">${bar('100%', 38, 9)}</div>
    <div class="log skeleton" ...${status(label)}>${repeat(rows, i => html`<div class="log-row">
      <div class="log-graph">${icon(11)}</div><div class="log-main"><div class="log-subject">${title(i)}</div>
      <span class="log-meta">${bar(58)}${bar(64)}</span></div></div>`)}
    </div>`;
}

function Explorer({ label, rows, mode = 0 }) {
  return html`<div class="skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="tree-row" style=${{ '--depth': mode }}>
      <span class="tree-twisty"></span>${icon(16)}${bar(['38%', '54%', '30%', '42%'][i % 4])}
    </div>`)}
  </div>`;
}

function CodeFrame({ label }) {
  return html`<div class="ide code-page skeleton" data-pane="files" ...${status(label)}>
    <div class="ide-head">
      <div class="code-location">${icon(30)}${bar('54%', 14)}</div>
      <div class="ide-search">${bar('52%')}</div>
      <div class="code-tools">${icon(20)}<span class="hide-mobile">${bar(94, 20)}</span></div>
    </div>
    <div class="ide-body">
      <div class="ide-files">
        <div class="side-tabs">${bar('46%', 32, 8)}${bar('46%', 32, 8)}</div>
        <div class="pane-head">${bar('33%')}<div class="spacer"></div>${bar(110, 14)}</div>
        <div class="tree"><${Explorer} rows=${12} label="Loading files" /></div>
      </div>
      <div class="ide-main"><div class="editor-area">
        <div class="editor-tabs">${bar(144, 34, 8)}${bar(136, 34, 8)}</div>
        <div class="editor-crumbs">${bar('29%')}<div class="spacer"></div>${bar('23%')}</div>
        <div class="editor-body"><${Skeleton} kind="code" rows=${22} label="Loading file" /></div>
      </div></div>
    </div>
    <div class="ide-status">${bar(130)}<div class="spacer"></div>${bar('20%')}</div>
    <div class="ide-nav">${bar('90%', 40)}</div>
  </div>`;
}

function SqlRows({ label, rows }) {
  return html`<div class="sk-sql-rows skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div>${bar(18)}${bar(54)}${bar(i % 2 ? 80 : 104)}${bar(68)}${bar(90)}${bar(132)}</div>`)}
  </div>`;
}

function SqlFrame({ label }) {
  return html`<div class="ide sql skeleton" data-pane="editor" ...${status(label)}>
    <div class="ide-head">${icon(28)}${bar(84)}${bar(140, 34, 9)}<div class="spacer"></div>${icon(22)}</div>
    <div class="ide-body">
      <div class="ide-files"><div class="files-pane">
        <div class="pane-head">${bar(102)}<div class="spacer"></div>${icon(18)}${icon(18)}</div>
        <div class="sql-find">${bar('60%')}</div>
        <div class="tree">${repeat(4, i => html`<div class="tree-row sql-source" style=${{ '--depth': 0 }}>
          <span class="tree-twisty"></span>${icon(20)}<span class="tree-name">${bar([90, 78, 106, 72][i])}${bar(116, 9)}</span></div>`)}</div>
      </div></div>
      <div class="ide-main">
        <div class="editor-area">
          <div class="editor-tabs">${bar(142, 34, 9)}${icon(18)}</div>
          <div class="sql-bar"><div class="sql-target">${bar(180, 32, 8)}${bar(102, 32, 8)}</div>
            <div class="sql-actions">${icon(20)}${bar(90, 32, 8)}${bar(70, 32, 8)}${bar(72, 32, 8)}</div></div>
          <div class="editor-body"><${Skeleton} kind="code" rows=${8} label="Loading query" /></div>
        </div>
        <div class="ide-term"><div class="sql-results"><div class="pane-head term-head">${bar(84)}</div>
          <${SqlRows} rows=${10} label="Loading results" /></div></div>
      </div>
    </div>
    <div class="ide-status">${bar(132)}<div class="spacer"></div>${bar('25%')}</div>
    <div class="ide-nav">${bar('92%', 36, 8)}</div>
  </div>`;
}

const layouts = {
  sqlFrame: SqlFrame, sqlRows: SqlRows,
  explorer: Explorer, codeFrame: CodeFrame,
  commit: History, history: History, memory: History,
  chat: Thread, log: Log, queries: Log, users: Users, identities: AccountList,
  activity: Overview, projects: Overview, accounts: Overview, index: ChatIndex, hosts: Hosts, diff: Diff,
  providers: Settings, resources: Settings, form: Settings, schedule: Records, approvals: ApprovalInbox, files: Records, stashes: Records,
};

export function Skeleton({ kind = 'list', rows = 4, label = 'Loading', mode }) {
  const layout = layouts[kind];
  if (layout) return layout({ kind, rows, label, mode });
  if (kind === 'projectMembers') return html`<div class="skeleton" ...${status(label)}>
    ${repeat(rows, i => html`<div class="row member" aria-hidden="true">${icon(15)}
      <span class="member-info">${bar([84, 60, 98][i % 3])}${bar('52%')}</span></div>`)}
  </div>`;
  if (kind === 'usage') return html`<div class="side-bottom skeleton" ...${status(label)}>
    ${repeat(2, () => html`<div class="usage"><div class="usage-row"><span>${bar(36)}</span><span>${bar(44)}</span></div>
      <div class="meter"></div></div>`)}
  </div>`;
  if (kind === 'rail') return html`<div class="rail-projects skeleton" ...${status(label)}>${repeat(rows, () => icon(36))}</div>`;
  return html`<span class=${`skeleton sk-rows sk-${kind}`} ...${status(label)}>
    ${repeat(kind === 'line' || kind === 'media' ? 1 : rows, i =>
      html`<span class="sk-row" aria-hidden="true" key=${i}><span></span></span>`)}
  </span>`;
}
