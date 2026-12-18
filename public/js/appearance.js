import { html } from './lib.js';
import { Icon } from './ui.js';
import { PALETTES, THEMES, isDark, palette, theme } from './theme.js';

// Local sample content only. Changing a theme never exposes messages from the open chat.
function WorkspacePreview() {
  return html`<figure class="appearance-preview">
    <figcaption><${Icon} name="monitor" />Live preview<span>${isDark.value ? 'Dark' : 'Light'} · ${PALETTES.find(([id]) => id === palette.value)?.[1]}</span></figcaption>
    <div class="theme-preview" aria-hidden="true">
      <svg class="preview-sky" viewBox="0 0 600 400" preserveAspectRatio="xMidYMid slice">
        <circle cx="483" cy="78" r="46" fill="var(--a6)" />
        <path fill="var(--a5)" d="M0 55Q88 37 192 134T408 157Q518 142 600 61V400H0Z"/>
        <path fill="var(--a7)" d="M0 163Q95 222 254 204C412 186 482 123 600 139V400H0Z"/>
        <path fill="var(--a8)" d="M0 335Q131 198 300 266T600 203V400H0Z"/>
        <path fill="var(--a9)" d="M0 292Q92 242 232 323T600 283V400H0Z"/>
      </svg>
      <div class="sample-window">
        <div class="sample-rail"><${Icon} name="search" /><${Icon} name="clock" /><b>DA</b><b>AP</b><span></span><${Icon} name="settings" /></div>
        <div class="sample-chats"><strong>Dalang</strong><span><${Icon} name="plus" />New chat</span>
          <small>Today</small><div>UI updates</div><div>API review</div><div>Release notes</div></div>
        <div class="sample-thread">
          <div class="sample-head">UI updates<${Icon} name="panel-left" /></div>
          <div class="sample-message">Update the sidebar</div>
          <div class="sample-reply"><${Icon} name="circle-check" />Sidebar updated</div>
          <div class="sample-file"><${Icon} name="file" />sidebar.css <span>+24</span></div>
          <div class="sample-prompt"><${Icon} name="plus" />Ask a follow-up<${Icon} name="arrow-up" /></div>
        </div>
      </div>
    </div>
  </figure>`;
}

export function Appearance() {
  return html`<p class="dim">Changes apply instantly and stay on this device.</p>
    <div class="appearance-layout">
      <div class="appearance-options">
        <section class="appearance-block">
          <h2>Theme</h2>
          <div class="theme-options" role="group" aria-label="Theme">
            ${THEMES.map(([id, name, icon]) => html`<button key=${id} aria-pressed=${theme.value === id} onClick=${() => { theme.value = id; }}>
              <${Icon} name=${icon} />${name}</button>`)}
          </div>
          <p class="dim small">System follows your device’s light or dark mode.</p>
        </section>
        <section class="appearance-block">
          <h2>Accent palette</h2>
          <div class="palette-options" role="group" aria-label="Accent palette">
            ${PALETTES.map(([id, name, note]) => html`<button key=${id} aria-pressed=${palette.value === id} onClick=${() => { palette.value = id; }}>
              <span class="palette-sample" data-palette=${id} aria-hidden="true"><span></span></span>
              <span class="palette-name"><strong>${name}</strong><span class="dim small">${note}</span></span>
              <span class="choice-mark">${palette.value === id && html`<${Icon} name="check" class="tiny" />`}</span>
            </button>`)}
          </div>
        </section>
      </div>
      <${WorkspacePreview} />
    </div>`;
}
