// The composer: prompt box with its draft, attachments, the queue, model and effort, Stop and Send.
import { Skeleton } from './loading.js';
import { useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-hooks.js';
import { html, cx } from './lib.js';
import { api } from './api.js';
import { DRIVERS, EngineIcon, Icon, BusyDots } from './ui.js';
import { focusCommand, placePopup } from './popup.js';
import { tokens, usageText, usageTitle } from './format.js';
import { guarded, sendFirstPrompt, toast } from './store.js';
import { chat, refreshQueue } from './chat-view.js';
import { MENTION, MENTION_KINDS, mentionKind, mentionText, menuItems, refreshes } from './mention-kinds.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const BACKEND_OPTIONS = [['claude', 'Claude Code'], ['codex', 'Codex']];

/** Model and effort for one chat on its agent CLI (`backend`): '' follows the global default, shown as the first option. */
function useModelChoices(id, backend) {
  const [state, setState] = useState({ list: [], globalModel: '', globalEffort: '', backend: 'Codex' });
  useEffect(() => {
    if (!backend) return undefined;
    let live = true;
    const q = backend === 'claude' ? '?backend=claude' : '';
    Promise.all([
      api(`/api/models${q}`),
      api(`/api/settings/default-model${q}`).catch(() => ({ model: '' })),
      api(`/api/settings/default-effort${q}`).catch(() => ({ effort: '' })),
    ]).then(([list, m, e]) => {
      if (live) setState({ list, globalModel: m.model, globalEffort: e.effort, backend: backend === 'claude' ? 'Claude Code' : 'Codex' });
    }).catch(() => {});
    return () => { live = false; };
  }, [id, backend]);
  return state;
}

// "/custom" at the very start of the box, whole or still being typed ("/cu"), then the skill's name so far.
const SKILL = /^(\s*)\/(\w+)(?:\s+([\w-]*))?$/;

/**
 * The @db / @ssh list above the box: the connections and hosts agents may use, inserted as "@db:<id>" / "@ssh:<id>".
 * Also the document templates ("@template:<name>") and the custom skills, listed when the box starts with "/custom" and inserted as "/custom <name>".
 */
function useMentions(box, setText) {
  const [at, setAt] = useState(null);
  const [lists, setLists] = useState({});
  const [sel, setSel] = useState(0);
  const loading = useRef({});
  const pop = useRef(null);
  // Arrow keys move through a list taller than the popup: keep the chosen one in sight.
  useEffect(() => { pop.current?.querySelector('.menu-item.active')?.scrollIntoView({ block: 'nearest' }); }, [sel, at]);

  const update = (el) => {
    const caret = el.selectionStart;
    const before = el.selectionEnd === caret ? el.value.slice(0, caret) : null;
    const m = before?.match(MENTION);
    const s = !m && before?.match(SKILL);
    // A name is only offered after the whole word: "/cu" lists them all, "/cu x" is not this command.
    const skill = s && 'custom'.startsWith(s[2].toLowerCase()) && (s[3] === undefined || s[2].toLowerCase() === 'custom');
    if (!m && !skill) { setAt(null); return; }
    const kind = mentionKind(m?.[2].toLowerCase(), skill);
    setAt(skill ? { kind, start: s[1].length, end: caret, filter: (s[3] || '').toLowerCase() }
      : { kind, start: caret - m[0].length + m[1].length, end: caret, filter: m[3].toLowerCase() });
    setSel(0);
    // Skills and templates are read again each time their list opens: one added in Settings shows without a reload.
    if (refreshes(kind) ? at?.kind !== kind : !loading.current[kind]) {
      loading.current[kind] = true;
      api(MENTION_KINDS[kind].url)
        .then((l) => setLists((ls) => ({ ...ls, [kind]: menuItems(kind, l) })))
        .catch((e) => { loading.current[kind] = false; toast(e.message, 'err'); });
    }
  };

  const list = at && lists[at.kind];
  const items = (list || []).filter((x) => !at.filter || x.id.toLowerCase().includes(at.filter) || x.label.toLowerCase().includes(at.filter));

  const pick = (item) => {
    const el = box.current;
    const ref = mentionText(at.kind, item.id);
    const next = el.value.slice(0, at.start) + ref + el.value.slice(at.end);
    setText(next);
    setAt(null);
    const caret = at.start + ref.length;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(caret, caret); });
  };

  /** True when the key moved through or picked from the list (the box must not handle it too). */
  const onKey = (e) => {
    if (!at) return false;
    if (e.key === 'Escape') { setAt(null); return true; }
    if (!items.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
      return true;
    }
    // Plain Enter or Tab picks; Shift+Enter (new line), Ctrl/Cmd+Enter (send) and Shift+Tab keep their own meaning.
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { pick(items[Math.min(sel, items.length - 1)]); return true; }
    return false;
  };

  const kind = at && MENTION_KINDS[at.kind];
  const menu = at && html`<div class="mention-pop" ref=${pop} role="listbox" aria-label=${kind.label}>
    <div class="menu-label">${kind.label}</div>
    ${!list ? html`<${Skeleton} kind="compact" rows=${3} label="Loading suggestions" />`
      : !items.length ? html`<div class="mention-empty">${list.length ? 'No match' : kind.none}</div>`
      : items.map((x, i) => html`<button key=${x.id} type="button" role="option" aria-selected=${i === sel}
          class=${cx('menu-item', i === sel && 'active')} title=${x.note || x.label}
          onMouseDown=${(e) => e.preventDefault()} onMouseEnter=${() => setSel(i)} onClick=${() => pick(x)}>
          ${x.engine ? html`<${EngineIcon} driver=${x.engine} />` : html`<${Icon} name=${kind.icon} />`}<span class="mention-id">${x.id}</span>
          <span class="mention-sub">${[x.label !== x.id && x.label, x.engine && DRIVERS[x.engine], x.note].filter(Boolean).join(' · ')}</span>
        </button>`)}
  </div>`;
  return { update, onKey, menu, close: () => setAt(null) };
}

function ChipSelect({ icon, title, value, options, onChange, disabled = false }) {
  const [expanded, setExpanded] = useState(false);
  const wrap = useRef(null);
  const trigger = useRef(null);
  const menu = useRef(null);
  const current = options.find(([v]) => v === value) || options[0];
  const close = (restore = false) => { setExpanded(false); if (restore) trigger.current?.focus(); };
  useLayoutEffect(() => {
    if (!expanded) return;
    placePopup(menu.current, trigger.current, 'start');
    (menu.current.querySelector('[aria-checked="true"]') || menu.current.querySelector('button'))?.focus();
  }, [expanded]);
  useEffect(() => { if (disabled) setExpanded(false); }, [disabled]);
  useEffect(() => {
    if (!expanded) return undefined;
    const outside = (e) => { if (!wrap.current?.contains(e.target)) close(); };
    const scroll = (e) => { if (!menu.current?.contains(e.target)) close(); };
    const resize = () => close();
    document.addEventListener('pointerdown', outside);
    addEventListener('scroll', scroll, true);
    addEventListener('resize', resize);
    return () => {
      document.removeEventListener('pointerdown', outside);
      removeEventListener('scroll', scroll, true);
      removeEventListener('resize', resize);
    };
  }, [expanded]);
  const open = () => { if (!disabled) setExpanded(true); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    focusCommand(menu.current, e.key);
  };
  return html`<div class="chip-picker" ref=${wrap}
    onBlur=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) close(); }}>
    <button type="button" ref=${trigger} class=${cx('select-chip', expanded && 'open')} title=${title}
      aria-label=${`${title}: ${current?.[1] || ''}`} aria-haspopup="menu" aria-expanded=${expanded} disabled=${disabled}
      onClick=${() => expanded ? close() : open()}
      onKeyDown=${(e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } }}>
      <${Icon} name=${icon} /><span>${current?.[1]}</span><${Icon} name="chevron-down" class="tiny" />
    </button>
    ${expanded && html`<div ref=${menu} class="menu-pop chip-picker-menu" role="menu" aria-label=${title} onKeyDown=${onKey}>
      <div class="menu-label">${title}</div>
      ${options.map(([v, label]) => html`<button key=${v} type="button" role="menuitemradio" aria-checked=${v === current?.[0]}
        tabIndex="-1" class=${cx('menu-item', v === current?.[0] && 'selected')}
        onClick=${() => { close(true); if (v !== value) onChange(v); }}>
        <span class="picker-option-label">${label}</span>
        ${v === '' && html`<span class="picker-default">Default</span>`}
        <${Icon} name="check" class=${v !== current?.[0] && 'invisible'} />
      </button>`)}
    </div>`}
  </div>`;
}

function ContextMeter({ context, total }) {
  if (!context && !total) return null;
  const percent = context?.window > 0 ? Math.round(100 * context.tokens / context.window) : null;
  const details = [
    context && `Last request: ${tokens(context.tokens)}${context.window ? ` / ${tokens(context.window)}` : ''} tokens`,
    total && `Chat total: ${usageText(total)}`,
  ].filter(Boolean).join('\n');
  return html`<button class="context-meter" type="button" aria-label=${details}
    title=${total ? `${details}\n${usageTitle(total)}` : details} onClick=${() => toast(details)}>
    ${percent != null ? html`<span class="context-ring" style=${ { '--used': `${Math.min(percent, 100)}%` } }></span>${percent}%`
      : html`<${Icon} name="info" />${context ? tokens(context.tokens) : 'Usage'}`}
  </button>`;
}

export function Composer({ id, files, setFiles, reuse, draft }) {
  const conv = draft ? draft.value : chat.conv.value;
  const updateDraft = (patch) => { draft.value = { ...draft.peek(), ...patch }; };
  const running = conv?.status === 'running';
  const queue = chat.queue.value;
  const { list, globalModel, globalEffort, backend } = useModelChoices(id, draft || conv?.id === id ? conv.backend : null);
  const [text, setText] = useState(() => draft?.peek().text || '');
  const [busy, setBusy] = useState(false);
  const sending = draft ? conv.sending : busy;
  const setSending = draft ? (value) => updateDraft({ sending: value }) : setBusy;
  const box = useRef(null);
  const fileInput = useRef(null);
  const draftTimer = useRef(0);
  const draftLoaded = useRef(false);
  const mention = useMentions(box, (value) => { setText(value); saveDraft(value); });

  useEffect(() => { if (!draft) setText(''); mention.close(); draftLoaded.current = false; }, [id]);
  // The saved draft comes with the chat; it only fills an empty box, once.
  useEffect(() => {
    if (conv && conv.id === id && !draftLoaded.current) {
      draftLoaded.current = true;
      if (conv.draft) setText((t) => t || conv.draft);
    }
  }, [conv, id]);

  const saveDraft = (value) => {
    if (draft) return updateDraft({ text: value });
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => api(`/api/conversations/${id}/draft`, { method: 'PUT', body: { draft: value } }).catch(() => {}), 800);
  };

  // Reusing a prompt appends text only. Attachments and any unsent draft stay intact.
  useLayoutEffect(() => {
    reuse.current = (prompt) => {
      if (sending) return;
      const next = text ? `${text}\n\n${prompt}` : prompt;
      mention.close();
      setText(next);
      saveDraft(next);
      box.current?.focus();
      requestAnimationFrame(() => box.current?.setSelectionRange(next.length, next.length));
    };
    return () => { reuse.current = null; };
  }, [text, id, sending]);
  useLayoutEffect(() => {
    const el = box.current;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const send = guarded(async () => {
    const prompt = text.trim();
    if (!prompt || sending || draft?.peek().sending) return;
    mention.close();
    setSending(true);
    try {
      const attachments = [];
      for (const f of files) {
        const form = new FormData();
        form.append('file', f);
        attachments.push((await api('/api/uploads', { method: 'POST', form })).path);
      }
      if (draft) return await sendFirstPrompt(draft, prompt, attachments);
      await api(`/api/conversations/${id}/prompts`, { method: 'POST', body: { prompt, attachments } });
      clearTimeout(draftTimer.current);
      setText('');
      setFiles((current) => current.filter((file) => !files.includes(file)));
      await api(`/api/conversations/${id}/draft`, { method: 'PUT', body: { draft: '' } });
      await refreshQueue(id);
    } finally {
      setSending(false);
      box.current?.focus();
    }
  });

  // Ctrl+V with a screenshot or copied files attaches them; plain text pastes as usual. Screenshots all arrive as
  // "image.png", so they get a unique name.
  const onPaste = (e) => {
    const pasted = [...(e.clipboardData?.files || [])];
    if (!pasted.length) return;
    e.preventDefault();
    const stamp = Date.now();
    setFiles((fs) => [...fs, ...pasted.map((f, i) => (f.name && f.name !== 'image.png' ? f
      : new File([f], `pasted-${stamp}-${i + 1}.${(f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg')}`, { type: f.type })))]);
  };

  // Desktop: Enter sends, Shift+Enter is a new line. Touch keyboards keep Enter as a new line (the button sends).
  const onKeyDown = (e) => {
    if (mention.onKey(e)) { e.preventDefault(); return; }
    if (e.key === 'Enter' && !e.isComposing && (e.ctrlKey || e.metaKey || (matchMedia('(pointer: fine)').matches && !e.shiftKey))) {
      e.preventDefault();
      send();
    }
  };

  const stop = guarded(async () => {
    const r = await api(`/api/conversations/${id}/cancel`, { method: 'POST' });
    toast(r.cancelled ? 'Stopped' : 'Nothing was running');
  });
  const unqueue = (item) => guarded(async () => { await api(`/api/queue/${item.id}`, { method: 'DELETE' }); await refreshQueue(id); });

  const currentModel = conv?.model || '';
  const currentEffort = conv?.effort || '';
  const modelOptions = [['', list.find((m) => m.slug === globalModel)?.name || globalModel || `${backend} default`], ...list.filter((m) => m.slug !== globalModel).map((m) => [m.slug, m.name || m.slug])];
  if (currentModel && currentModel !== globalModel && !list.some((m) => m.slug === currentModel)) modelOptions.push([currentModel, currentModel]);
  const supported = list.find((m) => m.slug === (currentModel || globalModel))?.efforts;
  const effortChoices = (supported?.length ? supported : EFFORTS).filter((v) => v !== globalEffort);
  const effortValue = currentEffort === globalEffort ? '' : currentEffort;
  const effortOptions = [...new Set(['', ...effortChoices, ...(effortValue && !effortChoices.includes(effortValue) ? [effortValue] : [])])]
    .map((v) => [v, v || globalEffort || 'default effort']);

  const setModel = guarded(async (value) => {
    if (draft) return updateDraft({ model: value });
    await api(`/api/conversations/${id}/model`, { method: 'PUT', body: { model: value } });
    chat.conv.value = { ...chat.conv.value, model: value };
  });
  // Another CLI: a new session there, told the chat so far; model and effort go back to its defaults.
  const setBackend = guarded(async (value) => {
    if (value === conv?.backend) return;
    if (draft) return updateDraft({ backend: value, model: '', effort: '' });
    await api(`/api/conversations/${id}/backend`, { method: 'PUT', body: { backend: value } });
    chat.conv.value = { ...chat.conv.value, backend: value, thread_id: null, model: '', effort: '', context_usage: null };
    toast(`Next turn runs on ${value === 'claude' ? 'Claude Code' : 'Codex'}, in a new session told this chat so far`);
  });
  const setEffort = guarded(async (value) => {
    if (draft) return updateDraft({ effort: value });
    await api(`/api/conversations/${id}/effort`, { method: 'PUT', body: { effort: value } });
    chat.conv.value = { ...chat.conv.value, effort: value };
  });

  return html`<div class="composer-wrap">
    ${queue.length > 0 && html`<div class="queue">
      <span class="queue-label"><${Icon} name="clock" />Queued</span>
      ${queue.map((item) => html`<span class="chip" key=${item.id} title=${item.prompt}>
        <span class="chip-text">${item.prompt}</span>
        <button aria-label="Remove from queue" title="Remove from queue" onClick=${unqueue(item)}><${Icon} name="x" /></button>
      </span>`)}
    </div>`}
    <div class=${cx('composer', sending && 'busy')}>
      ${mention.menu}
      ${files.length > 0 && html`<div class="attachments">
        ${files.map((f, i) => html`<span class="chip" key=${i}><${Icon} name="paperclip" /><span class="chip-text">${f.name}</span>
          <button disabled=${draft && sending} aria-label=${`Remove ${f.name}`} onClick=${() => setFiles(files.filter((_, j) => j !== i))}><${Icon} name="x" /></button></span>`)}
      </div>`}
      <textarea ref=${box} rows="1" value=${text} aria-label="Message" readOnly=${draft && sending}
        placeholder=${running ? 'Queue a follow-up…' : chat.model.blocks.length ? 'Ask a follow-up or use @db, @ssh…' : `Message ${backend}…`}
        onInput=${(e) => { setText(e.currentTarget.value); saveDraft(e.currentTarget.value); mention.update(e.currentTarget); }}
        onKeyDown=${onKeyDown} onPaste=${onPaste} onBlur=${mention.close}
        onClick=${(e) => mention.update(e.currentTarget)}
        onKeyUp=${(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') mention.update(e.currentTarget); }}></textarea>
      <div class="composer-bar">
        <button class="icon-btn" aria-label="Attach files" disabled=${draft && sending} title="Attach files" onClick=${() => fileInput.current.click()}><${Icon} name="plus" /></button>
        <input ref=${fileInput} type="file" multiple hidden onChange=${(e) => { const picked = [...e.currentTarget.files]; setFiles((current) => [...current, ...picked]); e.currentTarget.value = ''; }} />
        <div class="composer-opts">
        <${ChipSelect} key=${`${id}-agent`} icon=${conv?.backend === 'claude' ? 'asterisk' : 'terminal'} title=${running ? 'Agent (change it once this turn is done)' : 'Agent'}
          value=${conv?.backend || 'codex'} options=${BACKEND_OPTIONS} disabled=${running || (draft && sending)} onChange=${setBackend} />
        <${ChipSelect} key=${`${id}-${conv?.backend}-model`} icon="cpu" title="Model" value=${currentModel === globalModel ? '' : currentModel} options=${modelOptions} disabled=${draft && sending} onChange=${setModel} />
        <${ChipSelect} key=${`${id}-${conv?.backend}-effort`} icon="brain" title="Reasoning effort" value=${effortValue} options=${effortOptions} disabled=${draft && sending} onChange=${setEffort} />
        </div>
        <div class="spacer"></div>
        <${ContextMeter} context=${conv?.context_usage} total=${conv?.token_usage} />
        ${running && html`<button class="btn sm stop" onClick=${stop} aria-label="Stop" title="Stop the running turn"><${Icon} name="square" /><span>Stop</span></button>`}
        <button class="send" aria-label=${running ? 'Queue' : 'Send'} title=${running ? 'Queue (runs after this turn)' : 'Send'} disabled=${!text.trim() || sending} onClick=${send}>
          ${sending ? html`<${BusyDots} />` : html`<${Icon} name="arrow-up" />`}
        </button>
      </div>
    </div>
  </div>`;
}
