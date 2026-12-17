// Label -> element resolution for the portal runner.
//
// A TC step names a control by its visible label (PRD wording). This module finds the
// element in a Playwright frame and returns a selector that is stable enough to cache.
//
// Order (first tier with a hit wins):
//   1. data-ui-field / data-ui-action element whose associated visible label equals the label
//      (or whose data-ui value equals the label, e.g. "plan-date")
//   2. any control whose <label>, aria-label, title or placeholder equals the label
//   3. button / link text equals the label
//   4. fuzzy: normalised (whitespace + punctuation stripped) equality, then containment
//
// Results are cached per menu in $BPQA_HOME/recipes/portal/<menuCd>.json.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const FIELD_KINDS = new Set(['fill', 'select', 'check']);

/** Normalises for fuzzy matching: NFKC, lower case, no whitespace, no punctuation/symbols. */
export function normalizeLabel(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Exact comparison form: collapsed whitespace, required markers (* :) trimmed. */
export function exactLabel(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[*\s]+|[*:：\s]+$/g, '')
    .trim();
}

/**
 * Runs inside the page (serialised by Playwright). Must not reference outer scope.
 * kind: 'field' | 'check' | 'select' | 'action' | 'any'
 */
function resolveInPage({ label, kind }) {
  const collapse = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const exact = (s) => collapse(s).replace(/^[*\s]+|[*:：\s]+$/g, '').trim();
  const norm = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const want = exact(label);
  const wantNorm = norm(label);
  const wantKebab = String(label ?? '').trim().toLowerCase();

  // Visible to a user: rendered, larger than a screen-reader-only 1px box, not aria-hidden.
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const shown = typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true }) : el.getClientRects().length > 0;
    if (!shown) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 && r.height <= 2) return false;
    return !el.closest('[aria-hidden=true]');
  };
  const FIELD_SEL = [
    'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image])',
    'select', 'textarea', '[contenteditable=""]', '[contenteditable=true]',
    '[role=textbox]', '[role=combobox]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=spinbutton]',
  ].join(',');
  const CHECK_SEL = 'input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch]';
  const ACTION_SEL = [
    'button', 'a[href]', 'input[type=button]', 'input[type=submit]', 'input[type=reset]',
    '[role=button]', '[role=link]', '[role=tab]', '[role=menuitem]', '[data-ui-action]', 'summary',
  ].join(',');

  // Text of a label-ish container without the text of the controls inside it.
  const ownText = (node) => {
    if (!node) return '';
    const clone = node.cloneNode(true);
    clone.querySelectorAll('input,select,textarea,button,datalist,option,[aria-hidden=true],script,style,[hidden]')
      .forEach((n) => n.remove());
    return collapse(clone.textContent);
  };
  const byIds = (ids) => String(ids ?? '').split(/\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)).filter(Boolean).map((n) => collapse(n.textContent));

  // Visible label texts associated with a control (tier 1/2 source).
  const labelTexts = (el) => {
    const out = [];
    if (el.id) {
      try {
        document.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`).forEach((l) => out.push(ownText(l)));
      } catch { /* invalid id */ }
    }
    const wrap = el.closest('label');
    if (wrap) {
      // Prefer the first text child (<span>라벨</span>) when the wrapper has one.
      const first = [...wrap.children].find((c) => !c.matches('input,select,textarea,button,datalist') && collapse(c.textContent));
      if (first && !first.contains(el)) out.push(collapse(first.textContent));
      out.push(ownText(wrap));
    }
    out.push(...byIds(el.getAttribute('aria-labelledby')));
    // Date range / field groups: <div data-ui-component=date-range><span data-ui-part=label>기간</span>…
    const group = el.closest('[data-ui-component],.xpf-search-field,.xpf-date-range-field,[role=group],fieldset');
    if (group && group !== wrap) {
      const part = group.querySelector(':scope [data-ui-part=label], :scope > legend, :scope > span:first-child');
      if (part && !part.contains(el)) out.push(collapse(part.textContent));
    }
    // Table form layout: <th>라벨</th><td><input></td>
    const cell = el.closest('td');
    if (cell) {
      let prev = cell.previousElementSibling;
      while (prev && !collapse(prev.textContent)) prev = prev.previousElementSibling;
      if (prev && prev.tagName === 'TH') out.push(collapse(prev.textContent));
    }
    // Plain sibling label: <span class=label>라벨</span><input>
    const prevSib = el.previousElementSibling;
    if (prevSib && /^(LABEL|SPAN|STRONG|B|DT)$/.test(prevSib.tagName) && !prevSib.querySelector('input,select,textarea')) {
      out.push(collapse(prevSib.textContent));
    }
    return out.filter(Boolean);
  };
  const attrTexts = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder')]
    .map(collapse).filter(Boolean);
  const actionText = (el) => {
    if (el.tagName === 'INPUT') return collapse(el.value);
    return collapse(el.innerText || el.textContent);
  };

  const openDialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')]
    .filter(visible);
  const scopes = openDialogs.length ? [openDialogs[openDialogs.length - 1], document] : [document];

  const isField = kind === 'field' || kind === 'select' || kind === 'check';
  const sel = kind === 'check' ? CHECK_SEL : isField ? FIELD_SEL : kind === 'action' ? ACTION_SEL : `${ACTION_SEL},${FIELD_SEL}`;

  const describe = (el, tier, strategy, text) => ({ el, tier, strategy, text });

  const candidatesIn = (scope) => {
    const all = [...scope.querySelectorAll(sel)];
    const vis = all.filter(visible);
    // Hidden custom checkboxes: keep them only when nothing visible exists.
    return vis.length ? vis.concat(kind === 'check' ? all.filter((e) => !visible(e)) : []) : all;
  };

  const tiers = (els) => {
    const hits = [];
    for (const el of els) {
      const uiField = el.getAttribute('data-ui-field');
      const uiAction = el.getAttribute('data-ui-action');
      const labels = labelTexts(el);
      const attrs = attrTexts(el);
      const own = !isField ? actionText(el) : '';
      // tier 1
      if ((isField && uiField) || (!isField && (uiAction || uiField))) {
        const pool = isField ? labels : [own, ...labels, ...attrs];
        const t = pool.find((x) => exact(x) === want);
        if (t !== undefined) { hits.push(describe(el, 1, 'data-ui+label', t)); continue; }
        if ((uiField && uiField === wantKebab) || (uiAction && uiAction === wantKebab)) {
          hits.push(describe(el, 1, 'data-ui-value', uiField || uiAction)); continue;
        }
      }
      // tier 2
      const t2 = [...labels, ...attrs].find((x) => exact(x) === want);
      if (t2 !== undefined) { hits.push(describe(el, 2, 'label/aria/placeholder', t2)); continue; }
      // tier 3
      if (!isField && el.matches('button,a[href],input[type=button],input[type=submit],[role=button],[role=link],[role=tab]')
          && exact(own) === want) {
        hits.push(describe(el, 3, 'button-text', own)); continue;
      }
      // tier 4
      const texts = [own, ...labels, ...attrs].filter(Boolean);
      const eq = texts.find((x) => norm(x) === wantNorm && wantNorm);
      if (eq !== undefined) { hits.push(describe(el, 4, 'fuzzy-equal', eq)); continue; }
      if (wantNorm.length >= 2) {
        const inc = texts.find((x) => { const n = norm(x); return n.length >= 2 && (n.includes(wantNorm) || wantNorm.includes(n)); });
        if (inc !== undefined) hits.push({ ...describe(el, 5, 'fuzzy-contains', inc), dist: Math.abs(norm(inc).length - wantNorm.length) });
      }
    }
    return hits;
  };

  const unique = (selector) => {
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  };
  const selectorFor = (el) => {
    if (el.id && unique(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
    for (const attr of ['data-ui-field', 'data-ui-action', 'name']) {
      const v = el.getAttribute(attr);
      if (v) {
        const s = `${el.tagName.toLowerCase()}[${attr}="${CSS.escape(v)}"]`;
        if (unique(s)) return s;
        const page = el.closest('[data-ui-page]')?.getAttribute('data-ui-page');
        if (page) {
          const scoped = `[data-ui-page="${CSS.escape(page)}"] ${s}`;
          if (unique(scoped)) return scoped;
        }
      }
    }
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n.id && unique(`#${CSS.escape(n.id)}`)) { parts.unshift(`#${CSS.escape(n.id)}`); break; }
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [n];
      parts.unshift(same.length > 1 ? `${n.tagName.toLowerCase()}:nth-of-type(${same.indexOf(n) + 1})` : n.tagName.toLowerCase());
    }
    return parts.join(' > ');
  };

  for (const scope of scopes) {
    const hits = tiers(candidatesIn(scope));
    if (!hits.length) continue;
    // For fill/select, a checkbox/radio sharing the label (e.g. "Rep [lookup] [x] 재직") ranks last.
    const checkLike = (el) => (kind === 'field' || kind === 'select') && el.matches('input[type=checkbox],input[type=radio],[role=checkbox],[role=switch]');
    hits.sort((a, b) => (Number(checkLike(a.el)) - Number(checkLike(b.el))) || (a.tier - b.tier) || ((a.dist ?? 0) - (b.dist ?? 0))
      || (Number(visible(b.el)) - Number(visible(a.el)))
      || (Number(Boolean(a.el.disabled)) - Number(Boolean(b.el.disabled))));
    const best = hits[0];
    const el = best.el;
    return {
      found: true,
      selector: selectorFor(el),
      tier: best.tier,
      strategy: best.strategy,
      matchedText: best.text,
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute('type') || '').toLowerCase(),
      role: el.getAttribute('role') || '',
      uiField: el.getAttribute('data-ui-field') || '',
      uiAction: el.getAttribute('data-ui-action') || '',
      text: (el.tagName === 'INPUT' ? el.value : collapse(el.innerText || el.textContent)).slice(0, 80),
      href: el.getAttribute('href') || '',
      inDialog: scope !== document,
      visible: visible(el),
      ambiguous: hits.filter((h) => h.tier === best.tier).length,
    };
  }
  // Nothing: return nearby label texts to help the TC author.
  const suggestions = new Set();
  for (const el of candidatesIn(document).slice(0, 300)) {
    for (const t of [...labelTexts(el), ...attrTexts(el), isField ? '' : actionText(el)]) {
      if (t && t.length <= 30) suggestions.add(exact(t));
    }
  }
  return { found: false, suggestions: [...suggestions].filter(Boolean).slice(0, 25) };
}

/** Maps a step verb to the resolver kind. */
export function kindForStep(verb) {
  if (verb === 'fill') return 'field';
  if (verb === 'select') return 'select';
  if (verb === 'check') return 'check';
  if (verb === 'click' || verb === 'openPopup' || verb === 'closePopup') return 'action';
  return 'any';
}

async function evalWithRetry(frame, fn, arg, tries = 3) {
  for (let i = 0; ; i += 1) {
    try {
      return await frame.evaluate(fn, arg);
    } catch (error) {
      const transient = /Execution context was destroyed|Cannot find context|navigat/i.test(String(error?.message));
      if (!transient || i >= tries - 1) throw error;
      await frame.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
}

/** Resolves a label inside one frame. Returns the in-page result plus the frame. */
export async function resolveInFrame(frame, label, kind) {
  const result = await evalWithRetry(frame, resolveInPage, { label, kind });
  return { ...result, frame };
}

/**
 * Resolves a label across frames (menu frame first, then the shell, whose open dialogs win).
 * `cache` is a RecipeCache (optional). Returns { found, frame, selector, ... } or { found:false, suggestions }.
 */
// PRD wording vs portal wording for the same control. Extend with config portal.labelSynonyms.
export const DEFAULT_LABEL_SYNONYMS = {
  검색: ['조회'],
  조회: ['검색'],
  초기화: ['리셋'],
  닫기: ['close'],
};

export async function resolveLabel(frames, label, kind, cache, synonyms = DEFAULT_LABEL_SYNONYMS) {
  const hit = await resolveOne(frames, label, kind, cache);
  // A fuzzy hit loses to an exact hit on a synonym ("검색" in the PRD is the "조회" button).
  if (hit.found && (hit.fromCache || hit.tier <= 3)) return hit;
  const base = exactLabel(label);
  // Derived synonyms: "회원찾기" is the "회원 검색" button, "회원검색" may be "회원 찾기".
  const derived = [];
  const m = base.match(/^(.*?)\s*(찾기|검색|조회)$/);
  if (m && m[1]) for (const w of ['검색', '찾기', '조회']) if (w !== m[2]) derived.push(`${m[1]} ${w}`, `${m[1]}${w}`);
  for (const alt of [...(synonyms?.[base] || []), ...derived]) {
    const altHit = await resolveOne(frames, alt, kind, null);
    if (altHit.found && (!hit.found || altHit.tier <= 3)) {
      if (cache && altHit.tier <= 4) cache.set(`${kind}:${label}`, pickCached({ ...altHit, strategy: `synonym:${alt}/${altHit.strategy}` }));
      return { ...altHit, strategy: `synonym:${alt}/${altHit.strategy}` };
    }
  }
  return hit;
}

function pickCached({ selector, tier, strategy, matchedText, tag, type, uiField, uiAction, text, href }) {
  return { selector, tier, strategy, matchedText, tag, type, uiField, uiAction, text, href };
}

async function resolveOne(frames, label, kind, cache) {
  const key = `${kind}:${label}`;
  const cached = cache?.get(key);
  if (cached) {
    for (const [order, frame] of frames.entries()) {
      if (frame.isDetached?.()) continue;
      const count = await frame.locator(cached.selector).count().catch(() => 0);
      const usable = order === 0 || await frame.locator(cached.selector).first()
        .evaluate((e) => !!e.closest('dialog[open],[role=dialog],[aria-modal=true]')).catch(() => false);
      if (count === 1 && usable) {
        const visible = await frame.locator(cached.selector).isVisible().catch(() => false);
        return { ...cached, found: true, frame, fromCache: true, visible };
      }
    }
  }
  let firstMiss = null;
  let hits = [];
  for (const [order, frame] of frames.entries()) {
    if (frame.isDetached?.()) continue;
    const r = await resolveInFrame(frame, label, kind).catch((error) => ({ found: false, error: String(error?.message || error) }));
    if (r.found) hits.push({ ...r, frame, order });
    else if (!firstMiss) firstMiss = r;
  }
  // The shell (any frame after the menu frame) only counts inside an open dialog: its own
  // controls (menu search, tabs, toasts) are never the menu's controls.
  if (frames.length > 1) hits = hits.filter((h) => h.order === 0 || h.inDialog);
  if (!hits.length) return firstMiss || { found: false, suggestions: [] };
  // An open dialog anywhere beats the page; an exact hit (tier <= 3) in the menu frame beats
  // the shell; fuzzy hits rank by tier, then frame order (menu frame first).
  const band = (h) => (h.tier <= 3 ? 0 : 1);
  hits.sort((a, b) => (Number(b.inDialog) - Number(a.inDialog)) || (band(a) - band(b))
    || (band(a) === 0 ? a.order - b.order || a.tier - b.tier : a.tier - b.tier || a.order - b.order));
  const best = hits[0];
  if (cache && best.tier <= 4) cache.set(key, pickCached(best));
  return best;
}

/** Per-menu cache of successful resolutions: recipes/portal/<menuCd>.json. */
export class RecipeCache {
  constructor(file) {
    this.file = file;
    this.data = {};
    this.dirty = false;
    if (file && existsSync(file)) {
      try { this.data = JSON.parse(readFileSync(file, 'utf8')).labels || {}; } catch { this.data = {}; }
    }
  }

  get(key) { return this.data[key]; }

  set(key, value) {
    const prev = this.data[key];
    if (prev && prev.selector === value.selector) return;
    this.data[key] = { ...value, savedAt: new Date().toISOString() };
    this.dirty = true;
  }

  delete(key) {
    if (this.data[key]) { delete this.data[key]; this.dirty = true; }
  }

  save() {
    if (!this.dirty || !this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify({ labels: this.data }, null, 2)}\n`);
    this.dirty = false;
  }
}

export function recipeFile(home, menuCd) {
  return join(home, 'recipes', 'portal', `${menuCd}.json`);
}
