// Keep the chrome in place while a page module is still in flight.
import { html } from './lib.js';
import { Skeleton } from './skeleton.js';

const line = () => html`<${Skeleton} kind="line" />`;
const head = () => html`<div class="chat-head">${line()}<div class="spacer"></div>${line()}</div>`;

function Navigation() {
  return html`<div class="settings-nav">
    <div class="settings-search skeleton"><span class="sk-action"></span></div>
    ${[2, 4, 4, 3].map(rows => html`<div class="settings-group"><h2>${line()}</h2>
      <${Skeleton} kind="compact" rows=${rows} label="Loading settings menu" /></div>`)}
  </div>`;
}

export function LoadingFrame({ name, hiddenSidebar }) {
  switch (name) {
    case 'CodeEditor':
      return html`<${Skeleton} kind="codeFrame" label="Loading editor" />`;
    case 'SqlEditor':
      return html`<${Skeleton} kind="sqlFrame" label="Loading SQL editor" />`;
    case 'AppPreview':
      return html`<main class="app-page" aria-busy="true"><header class="app-bar">${line()}</header><div class="app-stage"></div></main>`;
    case 'SettingsNav':
      return html`<${Navigation} />`;
    case 'SettingsView':
      return html`<main class="main settings-page">${head()}
        <article class="settings-content"><h1>${line()}</h1>
          <div class="settings-body"><${Skeleton} kind="form" rows=${2} label="Loading settings" /></div>
        </article>
      </main>`;
    case 'SshHostsView':
      return html`<main class="main ssh-page">${head()}<${Skeleton} kind="hosts" rows=${6} label="Loading SSH hosts" /></main>`;
    case 'Inspector':
      return html`<aside class="inspector"><div class="insp-head">${line()}</div>
        <div class="insp-body workspace-body"><div class="section-toggle">${line()}</div>
          <${Skeleton} kind="files" rows=${6} label="Loading changes" />
          ${[1, 2, 3].map(() => html`<div class="section-toggle">${line()}</div>`)}
        </div>
      </aside>`;
    default:
      return html`<div class=${'app with-rail no-insp' + (hiddenSidebar ? ' no-side' : '')} aria-busy="true">
        <aside class="sidebar rail-layout">
          <div class="project-rail"><${Skeleton} kind="rail" rows=${10} label="Loading projects" /></div>
          <div class="chat-index"><div class="index-head">${line()}</div>
            <div class="side-actions skeleton"><span class="sk-action"></span><span class="sk-action sk-search"></span></div>
            <div class="side-section"><${Skeleton} kind="index" rows=${7} label="Loading chats" /></div>
            <div class="nav-item archive-link">${line()}</div><${Skeleton} kind="usage" label="Loading usage" />
          </div>
        </aside>
        <main class="main home-page"><div class="overview">
          <div class="ov-intro"><div class="ov-greeting"><h1>${line()}</h1><p>${line()}</p></div></div>
          <div class="ov-cols"><section class="ov-activity">
            <div class="ov-filters"><div class="sk-tabs">${line()}${line()}${line()}</div></div>
            <div class="ov-feed"><${Skeleton} kind="activity" rows=${10} label="Loading chats" /></div>
          </section>
          <aside class="ov-side"><section class="ov-projects"><div class="ov-head">${line()}${line()}</div>
            <${Skeleton} kind="projects" rows=${8} label="Loading projects" /></section>
            <section class="ov-accounts"><h2>${line()}</h2><${Skeleton} kind="accounts" rows=${2} label="Loading usage" /></section>
          </aside></div>
        </div></main>
      </div>`;
  }
}
