import { html, cx } from './lib.js';
import { Icon } from './ui.js';
import { PALETTES, THEMES, palette, theme } from './theme.js';

// A miniature of the workspace, with the current accent in both modes.
function WorkspacePreview({ mode }) {
  return html`<span class=${`preview-${mode}`} aria-hidden="true">
    <svg class="preview-waves" viewBox="0 0 320 160" preserveAspectRatio="none">
      <path fill="currentColor" opacity=".22" d="M0 108C108 110 180 8 320 20V160H0Z" />
      <path fill="currentColor" opacity=".34" d="M0 43C102 18 176 146 320 76V160H0Z" />
      <path fill="currentColor" opacity=".5" d="M0 141C114 36 205 154 320 49V160H0Z" />
    </svg>
    <svg class="preview-window" viewBox="0 0 200 120" preserveAspectRatio="xMidYMin slice">
      <rect width="200" height="120" fill="var(--preview-bg)" />
      <rect width="53" height="120" fill="var(--preview-side)" />
      <path d="M53 0v120M53 22h147" stroke="var(--preview-line)" />
      <rect x="9" y="9" width="8" height="8" rx="2" fill="var(--accent)" />
      <rect x="6" y="27" width="41" height="12" rx="3" fill="var(--accent)" opacity=".18" />
      <rect x="114" y="33" width="72" height="15" rx="6" fill="var(--accent)" opacity=".28" />
      <circle cx="71" cy="62" r="4.5" fill="var(--accent)" />
      <rect x="65" y="93" width="122" height="19" rx="6" fill="none" stroke="var(--preview-line)" />
      <circle cx="176" cy="102" r="5.5" fill="var(--accent)" />
      <g fill="none" stroke-linecap="round" stroke-width="3.5">
        <path d="M22 13h18M67 12h34M84 62h71" stroke="var(--preview-text)" />
        <path d="M12 33h23M125 41h49" stroke="var(--preview-accent)" />
        <path d="M12 48h22M12 59h28M12 70h15M12 81h24M84 72h87M84 82h52M75 102h28" stroke="var(--preview-muted)" />
      </g>
    </svg>
  </span>`;
}

export function Appearance() {
  return html`
    <p class="dim">Theme and color changes apply immediately on this device.</p>
    <section class="appearance-block">
      <h2>Theme</h2>
      <p>Choose a mode or follow your system settings.</p>
      <div class="theme-options" role="group" aria-label="Theme">
        ${THEMES.map(([id, name, icon]) => html`<button key=${id} aria-pressed=${theme.value === id} onClick=${() => { theme.value = id; }}>
          <span class=${cx('theme-preview', id === 'system' && 'split')}>
            ${id !== 'dark' && html`<${WorkspacePreview} mode="light" />`}
            ${id !== 'light' && html`<${WorkspacePreview} mode="dark" />`}
          </span>
          <span class="theme-label"><${Icon} name=${icon} />${name}
            <span class="choice-mark">${theme.value === id && html`<${Icon} name="check" class="tiny" />`}</span>
          </span>
        </button>`)}
      </div>
    </section>
    <section class="appearance-block">
      <h2>Accent palette</h2>
      <p>Set the colors for buttons, selections and highlights.</p>
      <div class="palette-options" role="group" aria-label="Accent palette">
        ${PALETTES.map(([id, name, note]) => html`<button key=${id} aria-pressed=${palette.value === id} onClick=${() => { palette.value = id; }}>
          <span class="palette-sample" data-palette=${id} aria-hidden="true"><span></span></span>
          <span class="palette-name"><strong>${name}</strong><span class="dim small">${note}</span></span>
          <span class="choice-mark">${palette.value === id && html`<${Icon} name="check" class="tiny" />`}</span>
        </button>`)}
      </div>
    </section>`;
}
