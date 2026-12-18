// Portal runner: replays TC cases on the Sales Portal admin UI with Playwright.
//
// Shape of the target (read from the admin source, no hostnames here):
//   - `/dashboard?menuCd=<cd>` is a tabbed shell; each menu page lives in
//     `iframe[data-workspace-frame][data-tab-key]`, loaded with `embedded=true` and
//     `_salesPortalAuditMenuId=<cd>`. Dialogs may move to the shell document.
//   - Controls carry data-ui-page / -area / -field / -action / -component / -part / -state.
//   - Grids are plain <table class="xpf-data-table" data-xpf-grid-key> filled from JSON by
//     page modules; the virtual renderers keep `aria-rowcount` = data rows + header (+ footer),
//     the viewport keeps `data-ui-state` = idle|loading|ready|empty|error.
//   - Alerts go through `dialog[data-ui-component=alert-modal]` (in the shell when embedded).
//
// Public API:
//   createPortalRunner(config, runDir, opts?) -> { login(), runCase(tc, kase), close(), unresolved }
//   runPortalPool(config, runDir, jobs, opts?) -> { results, login, unresolved }

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DEFAULT_LABEL_SYNONYMS, kindForStep, RecipeCache, recipeFile, resolveLabel } from './portal-resolve.mjs';

export const DEFAULT_QUERY_POST_PATTERNS = [
  // Derived from the admin controllers: POST endpoints that only read.
  '(^|/)[a-z-]*search$', // /search, /sales-search, /business-search, /member-search, /calling/search
  '/scroll$', // virtual grid page fetches (JSON body)
  '/grid-data$', // grid JSON
  '/summary$', // summary rows for a search
  '/totals$', // footer totals for a search (e.g. sales status totals: requireRead, returns sums)
  '/job-posting-count$',
];
export const DEFAULT_IDLE_IGNORE = ['/signalr/', '/notifications/', '/long-jobs?/', '/push'];
const BLOCK_HOSTS = /(google-analytics|googletagmanager|gtag|doubleclick|hotjar|clarity\.ms|sentry|datadog|newrelic|nr-data|fonts\.googleapis|fonts\.gstatic|pushcenter)/i;
const UNSAFE_ACTION = /(excel|xlsx|download|export|bug-?report|logout|log-out|sign-?out|print)/i;
const UNSAFE_TEXT = /(엑셀|다운로드|내려받기|버그|오류\s*신고|로그아웃|인쇄|Excel|Download)/i;
const UNSAFE_PATH = /\/(logout|signout)(\/|$|\?)/i;
const ERROR_TEXT = /(실패|오류|에러|error|exception|권한이 없|접근할 수 없|처리할 수 없)/i;
const ACTION_TIMEOUT = 15000;
// Column names the portal renders differently from the legacy PRD (checked as equal, reported as aliased).
export const DEFAULT_COLUMN_ALIASES = { 연번: ['No', 'NO', '번호'], 순번: ['No', 'NO'] };

const today = () => new Date();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Converts PRD date wording to the value an <input type=date|month> accepts. */
export function normalizeDateValue(value, type = 'date') {
  let v = String(value ?? '').trim();
  const d = today();
  const rel = { 오늘: 0, 금일: 0, 어제: -1, 전일: -1, 내일: 1 };
  if (v in rel) { d.setDate(d.getDate() + rel[v]); v = iso(d); }
  if (/^(이번\s*달|당월)$/.test(v)) v = iso(d).slice(0, 7);
  let m = v.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})\.?$/) || v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) v = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = v.match(/^(\d{4})[.\-/](\d{1,2})$/) || v.match(/^(\d{4})(\d{2})$/);
  if (m) v = `${m[1]}-${m[2].padStart(2, '0')}`;
  if (type === 'month') return v.slice(0, 7);
  return v;
}

function homeFor(runDir, opts) {
  if (opts.home) return resolve(opts.home);
  if (process.env.BPQA_HOME) return resolve(process.env.BPQA_HOME);
  return resolve(runDir, '..', '..'); // runs/<runId>
}

export function portalStatePath(config, home) {
  const dir = config.portal?.profileDir || '.profile/portal';
  return join(dir.startsWith('/') ? dir : join(home, dir), 'state.json');
}

function compilePatterns(list) {
  return (list || []).map((p) => (p instanceof RegExp ? p : new RegExp(p, 'i')));
}

/** Write gate for a case: allowed only in write mode, for write cases, on allowed menus. */
export function writeAllowed(config, tc, kase) {
  const w = config.write || {};
  return w.mode === 'write' && kase.write === true
    && (w.allowMenus || []).map(String).includes(String(tc.menuCd));
}

function isWriteCase(tc, kase) {
  if (kase.write === true || kase.kind === 'write') return true;
  const writeLabels = new Set((tc.model?.buttons || []).filter((b) => b.kind === 'write').map((b) => b.label));
  return (kase.steps || []).some((s) => (s.do === 'click' || s.do === 'dblclick') && writeLabels.has(s.label));
}

function denyKind(config, tc, kase) {
  const deny = new Set(config.write?.denyKinds || []);
  if (!deny.size) return null;
  const byLabel = new Map((tc.model?.buttons || []).map((b) => [b.label, b]));
  for (const s of kase.steps || []) {
    const b = byLabel.get(s.label);
    if (b && (deny.has(b.kind) || [...deny].some((k) => String(b.note || '').includes(k)))) return b.label;
  }
  return null;
}

export async function launchBrowser(config = {}, { headless } = {}) {
  const { chromium } = await import('playwright');
  const portal = config.portal || {};
  const options = { headless: headless ?? portal.headless ?? true };
  if (portal.channel) options.channel = portal.channel;
  try {
    return await chromium.launch(options);
  } catch (error) {
    if (options.channel) throw error;
    // Bundled build missing: fall back to an installed Chrome.
    return chromium.launch({ ...options, channel: 'chrome' });
  }
}

// ---------------------------------------------------------------------------
// In-page readers (serialised by Playwright; no outer references)

function readPageState({ errorText, menu }) {
  const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && (typeof el.checkVisibility === 'function'
    ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0);
  const errRe = new RegExp(errorText, 'i');
  const errors = [];
  const texts = [];
  const push = (arr, t) => { t = collapse(t).slice(0, 200); if (t && !arr.includes(t)) arr.push(t); };

  const errPage = document.querySelector('[data-ui-page^="error"]');
  if (errPage) push(errors, `error page ${errPage.getAttribute('data-ui-page')}: ${collapse(errPage.querySelector('h1,h2')?.textContent)}`);
  document.querySelectorAll('[data-ui-state=error]').forEach((el) => {
    if (!visible(el)) return;
    const msg = el.querySelector('[data-empty-row],.xpf-empty,[role=status],[data-ui-part=message]');
    push(errors, `state=error: ${collapse(msg ? msg.innerText : el.innerText).slice(-160)}`);
  });
  document.querySelectorAll('[role=alert],.toast-error,.xpf-toast-error,.xpf-alert-error,.xpf-alert,.alert-danger').forEach((el) => {
    if (!visible(el)) return;
    const t = collapse(el.innerText);
    if (!t) return;
    push(texts, t);
    if (!el.classList.contains('xpf-alert') || errRe.test(t) || el.matches('.xpf-alert-error,.toast-error,.xpf-toast-error,.alert-danger')) {
      if (el.matches('[role=alert]') && !errRe.test(t)) return;
      push(errors, `alert: ${t}`);
    }
  });

  if (!menu) return { errors, texts, columns: [], rows: null, totals: [], hasGrid: false };
  document.querySelectorAll('h1,h2,h3,[data-ui-area=header],.xpf-section-title span,[data-ui-part=count]').forEach((el) => {
    if (visible(el)) push(texts, el.innerText);
  });

  // Primary grid: visible table with headers; prefer the admin grid markers, then the largest.
  const tables = [...document.querySelectorAll('table')].filter((t) => visible(t)
    && (t.tHead?.rows.length || t.querySelector('th,[role=columnheader]')) && !t.closest('dialog:not([open])'));
  const score = (t) => (t.matches('[data-xpf-grid-key],.xpf-data-table,[aria-rowcount]') ? 1e9 : 0)
    + t.getBoundingClientRect().width * Math.max(20, t.getBoundingClientRect().height);
  tables.sort((a, b) => score(b) - score(a));
  const grid = tables[0];
  let columns = [];
  let rows = null;
  let totals = [];
  let gridState = '';
  let domRows = 0;
  let ariaRows = null;
  let headRows = [];
  if (grid) {
    const head = grid.tHead?.rows.length ? grid.tHead.rows[grid.tHead.rows.length - 1] : grid.querySelector('tr');
    columns = [...(head?.cells || [])].filter((c) => visible(c) || c.offsetWidth > 0 || c.getClientRects().length)
      .map((c) => collapse(String(c.innerText || c.textContent).replace(/[↕↑↓▲▼△▽⇅⇵]/g, '')));
    const isTotal = (r) => /^(합계|소계|총계|총합|total)/i.test(collapse([...r.cells].map((c) => c.textContent).find((x) => collapse(x)) || ''));
    const body = [...grid.tBodies].flatMap((b) => [...b.rows]);
    const dataRows = body.filter((r) => !r.hasAttribute('data-empty-row') && !r.dataset.xpfGridVirtualSpacer
      && !r.hidden && !(r.cells.length === 1 && (r.cells[0].classList.contains('xpf-empty') || r.cells[0].colSpan > 1)));
    domRows = dataRows.filter((r) => !isTotal(r)).length;
    // First rows as shown, aligned with the header cells, for comparison with the data layer.
    const shown = [...(grid.tHead?.rows.length ? grid.tHead.rows[grid.tHead.rows.length - 1] : grid.querySelector('tr'))?.cells || []].map((c) => visible(c) || c.offsetWidth > 0 || c.getClientRects().length > 0);
    // An editable grid keeps its values in controls, not in text.
    const cellValue = (c) => {
      const ctl = c.querySelector('input:not([type=hidden]),select,textarea');
      if (!ctl) return collapse(c.innerText || c.textContent);
      if (ctl.tagName === 'SELECT') return collapse(ctl.selectedOptions[0]?.textContent || '');
      if (ctl.type === 'checkbox' || ctl.type === 'radio') {
        const on = c.querySelector('input:checked');
        return on ? collapse(on.closest('label')?.textContent || on.value) : '';
      }
      return collapse(ctl.value);
    };
    headRows = dataRows.filter((r) => !isTotal(r)).slice(0, 5).map((r) => [...r.cells].filter((_, i) => shown[i] !== false).map(cellValue));
    const foot = grid.tFoot && !grid.tFoot.hidden ? [...grid.tFoot.rows] : [];
    totals = [...foot, ...dataRows.filter(isTotal)].map((r) => [...r.cells].map((c) => collapse(c.innerText || c.textContent)));
    const ar = Number(grid.getAttribute('aria-rowcount'));
    if (Number.isFinite(ar) && ar > 0) {
      // aria-rowcount = data rows + header + footer *as it was when the rows were set*; a footer
      // toggled later (totals arriving after the rows) makes this off by one.
      ariaRows = Math.max(0, ar - (grid.tHead?.rows.length || 1) - foot.length);
      rows = Math.max(ariaRows, domRows);
    } else {
      rows = domRows;
    }
    const vp = grid.closest('[data-ui-state]');
    gridState = vp?.getAttribute('data-ui-state') || '';
  }
  // Result count text such as "총 12건".
  // Result count text ("조회 결과 23건", "총 3건", "1건 조회했습니다"); a labelled total wins over
  // other "N건" texts such as a render counter.
  let countText = '';
  const countTexts = [];
  for (const el of document.querySelectorAll('span,strong,em,b,p,div,output,[role=status]')) {
    if (el.children.length > 3) continue;
    const t = collapse(el.textContent);
    if (t.length <= 40 && /[\d,]+\s*건/.test(t) && !el.closest('table') && visible(el) && !countTexts.includes(t)) countTexts.push(t);
  }
  countText = countTexts.find((t) => /(조회\s*결과|총|전체|검색\s*결과)\s*:?\s*[\d,]+\s*건/.test(t))
    || countTexts.find((t) => /[\d,]+\s*건\s*(조회|검색)/.test(t))
    || countTexts.find((t) => !/렌더|선택/.test(t)) || '';
  const textRows = countText ? Number((/([\d,]+)\s*건/.exec(countText) || [])[1]?.replace(/,/g, '')) : null;
  if (countText) push(texts, countText);
  // Empty result: no data rows and an empty marker (or "0건") wins over aria-rowcount, which can
  // be stale while the footer/totals row toggles after the rows were set.
  if (grid && domRows === 0) {
    const scope = grid.closest('[data-ui-state]') || grid.parentElement || grid;
    const emptyShown = [...scope.querySelectorAll('[data-empty-row],.xpf-empty')].some(visible)
      || ['empty'].includes(gridState);
    const zeroCount = /(^|[^\d,])0\s*건/.test(countText);
    if (emptyShown || zeroCount) { rows = 0; ariaRows = 0; }
  }
  const busy = !!document.querySelector('[data-ui-state=loading],[aria-busy=true]');
  const rowCounts = { aria: ariaRows, dom: grid ? domRows : null, text: Number.isFinite(textRows) ? textRows : null };
  return { errors, texts: texts.slice(0, 40), columns, rows, domRows, rowCounts, head: headRows, totals, gridState, countText, busy, hasGrid: !!grid };
}

// Reads and dismisses an open alert modal / dialog that carries a message.
const DATE_WORD = /^(오늘|금일|어제|전일|내일|이번\s*달|당월)$/;
export function looksLikeDate(value) {
  // Only real calendar dates (19xx/20xx, month 1-12, day 1-31): "17503399" is a sales number, not a date.
  const isDate = (v) => {
    const m = /^(\d{4})[.\-/]?(\d{1,2})(?:[.\-/]?(\d{1,2}))?\.?$/.exec(v);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])];
    const compact = !/[.\-/]/.test(v);
    if (compact && v.length !== 8 && v.length !== 6) return false;
    return y >= 1900 && y <= 2099 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31;
  };
  const parts = String(value ?? '').split(/\s*~\s*/).map((v) => v.trim());
  return parts.length <= 2 && parts.every((v) => isDate(v) || DATE_WORD.test(v));
}

// In page: date inputs belonging to the same filter as `sel` (inside its field, or in the
// following sibling group such as `<div role=group>from ~ to</div>`).
function nearbyDateInputs(sel) {
  const el = document.querySelector(sel);
  if (!el) return [];
  const DATE = 'input[type=date],input[type=month],input[type=datetime-local]';
  const describe = (inputs) => inputs.slice(0, 2).map((i) => ({
    type: i.type,
    selector: i.id ? `#${CSS.escape(i.id)}` : i.name ? `input[name="${CSS.escape(i.name)}"]` : null,
  })).filter((d) => d.selector);
  const field = el.closest('label,.xpf-search-field,[data-ui-component],[role=group],td') || el.parentElement;
  let inputs = [...field.querySelectorAll(DATE)];
  for (let sib = field.nextElementSibling, i = 0; !inputs.length && sib && i < 2; sib = sib.nextElementSibling, i += 1) {
    inputs = sib.matches(DATE) ? [sib] : [...sib.querySelectorAll(DATE)];
    if (sib.matches(DATE) && sib.nextElementSibling) {
      const more = [...sib.parentElement.querySelectorAll(DATE)];
      inputs = more.slice(more.indexOf(sib), more.indexOf(sib) + 2);
    }
  }
  return describe(inputs);
}

function readAlertModal() {
  const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const modal = document.querySelector('dialog[data-ui-component=alert-modal][open],[data-ui-component=alert-modal]:not([hidden]):not(dialog)');
  if (!modal) return null;
  const message = collapse(modal.querySelector('[data-ui-part=message]')?.textContent || modal.innerText);
  const cancel = modal.querySelector('[data-alert-modal-cancel]:not([hidden]),[data-ui-action=cancel]:not([hidden])');
  const confirm = modal.querySelector('[data-alert-modal-confirm],[data-ui-action=confirm]');
  const kind = cancel ? 'confirm' : 'alert';
  (cancel || confirm)?.click();
  return { kind, message };
}

function domQuiet({ quietMs, capMs }) {
  return new Promise((done) => {
    let timer;
    const finish = (quiet) => { observer.disconnect(); clearTimeout(timer); clearTimeout(cap); done(quiet); };
    const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(() => finish(true), quietMs); });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(() => finish(true), quietMs);
    const cap = setTimeout(() => finish(false), capMs);
  });
}

// Visible loading markers only: some pages keep a hidden `[data-ui-state=loading]` element forever.
function visibleLoadingMarkers() {
  const vis = (el) => (typeof el.checkVisibility === 'function'
    ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0);
  return [...document.querySelectorAll('[data-ui-state=loading],[aria-busy=true]')].filter(vis)
    .map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${String(el.className).split(/\s+/)[0] || ''}`);
}

// ---------------------------------------------------------------------------

export async function createPortalRunner(config, runDir, opts = {}) {
  const home = homeFor(runDir, opts);
  const portal = config.portal || {};
  const baseUrl = String(portal.baseUrl || '').replace(/\/+$/, '');
  const origin = baseUrl ? new URL(baseUrl).origin : '';
  const entryPath = portal.entryPath || '/dashboard?menuCd={menuCd}';
  const queryPost = compilePatterns(portal.queryPostPatterns || DEFAULT_QUERY_POST_PATTERNS);
  const idleIgnore = compilePatterns(portal.idleIgnorePatterns || DEFAULT_IDLE_IGNORE);
  const actionTimeout = portal.actionTimeoutMs || ACTION_TIMEOUT;
  const idleCap = portal.idleTimeoutMs ?? 4000;
  const minGap = Number(portal.minRequestGapMs || 0);
  let lastRequestAt = 0;
  const runId = opts.runId || basename(runDir);
  const synonyms = { ...DEFAULT_LABEL_SYNONYMS, ...(portal.labelSynonyms || {}) };
  const columnAliases = { ...DEFAULT_COLUMN_ALIASES, ...(portal.columnAliases || {}) };
  const statePath = opts.statePath || portalStatePath(config, home);
  const shotsDir = join(runDir, 'shots');
  mkdirSync(shotsDir, { recursive: true });

  const ownsBrowser = !opts.browser;
  let browser = opts.browser || null;
  let context = null;
  let page = null;
  let loginState = opts.loginState || null;
  let current = { menuCd: null, frame: null, frameUrl: null };
  const caches = new Map();
  const unresolved = [];
  const forbiddenMenus = new Set();
  const unportedMenus = new Set();

  // Per-case recorder; listeners write into whatever `rec` is current.
  let rec = newRec();
  function newRec() {
    return {
      failed: [], server: [], console: [], blocked: [], dialogs: [], pending: new Set(), seq: 0,
      writeOk: false, waiters: new Set(), idleTimeout: false, idleUnmet: [], notClicked: [], settledSeq: -1,
      requests: [], step: -1, filled: [], responseReads: [],
    };
  }

  const sameOrigin = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
  const pathOf = (url) => { try { const u = new URL(url); return u.pathname; } catch { return ''; } };
  const isMenuRequest = (request) => {
    const type = request.resourceType();
    if (!['xhr', 'fetch', 'document'].includes(type)) return false;
    if (!sameOrigin(request.url())) return false;
    if (idleIgnore.some((re) => re.test(pathOf(request.url())))) return false;
    let frame = null;
    try { frame = request.frame(); } catch { return false; }
    if (!current.frame) return true;
    return frame === current.frame || frame === page.mainFrame() && type === 'document';
  };

  async function ensureContext() {
    if (context && page && !page.isClosed()) return;
    if (context) {
      // The page closed itself (e.g. a window.close() from a close button): open a fresh one.
      page = await context.newPage();
      attachPageListeners();
      current = { menuCd: null, frame: null, frameUrl: null };
      return;
    }
    if (!browser) browser = await launchBrowser(config, { headless: opts.headless });
    const contextOptions = {
      viewport: portal.viewport || { width: 1600, height: 900 },
      acceptDownloads: false,
      locale: 'ko-KR',
      timezoneId: portal.timezoneId || 'Asia/Seoul',
      serviceWorkers: 'block',
    };
    if (existsSync(statePath)) contextOptions.storageState = statePath;
    context = await browser.newContext(contextOptions);
    context.setDefaultTimeout(actionTimeout);
    context.setDefaultNavigationTimeout(Math.max(actionTimeout, 30000));
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = request.url();
      const type = request.resourceType();
      const method = request.method().toUpperCase();
      if (['image', 'font', 'media'].includes(type) || BLOCK_HOSTS.test(url) || UNSAFE_PATH.test(url)) {
        return route.abort('blockedbyclient');
      }
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const p = pathOf(url);
        const query = sameOrigin(url) && queryPost.some((re) => re.test(p));
        if (!query && !rec.writeOk) {
          rec.blocked.push({ method, url: sameOrigin(url) ? p : url });
          return route.abort('blockedbyclient');
        }
      }
      // Optional pacing per worker to keep load on a shared DEV server low.
      if (minGap > 0 && sameOrigin(url) && ['xhr', 'fetch', 'document'].includes(type)) {
        const wait = lastRequestAt + minGap - Date.now();
        lastRequestAt = Math.max(Date.now(), lastRequestAt + minGap);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
      return route.continue();
    });
    page = await context.newPage();
    attachPageListeners();
  }

  // Effective parameters of the menu's own requests, so the data layer can repeat the query.
  function recordRequest(request) {
    try {
      const u = new URL(request.url());
      const query = Object.fromEntries([...u.searchParams.entries()].filter(([k]) => !/^(_salesPortalAuditMenuId|embedded|v)$/.test(k)));
      let body;
      const raw = request.postData();
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
      }
      const entry = { method: request.method(), path: u.pathname, query, ...(body !== undefined ? { body } : {}), type: request.resourceType(), step: rec.step };
      rec.requests.push(entry);
      requestEntries.set(request, entry);
      if (rec.requests.length > 20) rec.requests.shift();
    } catch { /* ignore */ }
  }

  // Total count reported by a JSON response (totalCount / totalElements / total ...).
  async function recordResponseTotal(response) {
    const entry = requestEntries.get(response.request());
    if (!entry || response.status() >= 400) return;
    if (!/json/i.test(response.headers()['content-type'] || '')) return;
    try {
      const data = await response.json();
      const pick = (o) => {
        if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
        for (const k of ['totalCount', 'totalElements', 'totalRows', 'rowCount', 'total']) {
          const v = o[k];
          if (typeof v === 'number' && Number.isFinite(v)) return v;
          if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
        }
        return null;
      };
      const total = pick(data) ?? pick(data?.page) ?? pick(data?.meta) ?? pick(data?.rows) ?? pick(data?.data);
      if (total !== null) entry.total = total;
    } catch { /* not JSON */ }
  }

  function searchRequest() {
    const hasParams = (r) => Object.keys(r.query).length || (r.body && typeof r.body === 'object' && Object.keys(r.body).length);
    const candidates = rec.requests.filter((r) => !/\/(totals|summary)$/.test(r.path) && hasParams(r));
    const pick = candidates[candidates.length - 1] || rec.requests[rec.requests.length - 1];
    if (!pick) return undefined;
    const out = { method: pick.method, path: pick.path, query: pick.query, ...(pick.body !== undefined ? { body: pick.body } : {}) };
    // Total of the latest response on the same endpoint that reported one (later pages may not).
    const withTotal = rec.requests.filter((r) => r.path === pick.path && typeof r.total === 'number');
    if (withTotal.length) out.total = withTotal[withTotal.length - 1].total;
    let json = JSON.stringify(out);
    if (json.length > 2048) {
      // Keep it under 2 KB: drop empty parameters first, then cut long values.
      const trim = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== '' && v !== null)
        .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 120) : v]));
      out.query = trim(out.query);
      if (out.body && typeof out.body === 'object') out.body = trim(out.body);
      json = JSON.stringify(out);
      if (json.length > 2048) return { method: out.method, path: out.path, truncated: json.slice(0, 1900) };
    }
    return out;
  }

  const requestEntries = new WeakMap();

  function attachPageListeners() {
    page.on('request', (request) => {
      if (!isMenuRequest(request)) return;
      recordRequest(request);
      rec.pending.add(request);
      rec.seq += 1;
      rec.waiters.forEach((w) => w());
    });
    const finish = (request) => { rec.pending.delete(request); };
    page.on('requestfinished', finish);
    page.on('requestfailed', finish);
    page.on('response', (response) => {
      const request = response.request();
      if (requestEntries.has(request)) rec.responseReads.push(recordResponseTotal(response));
      const type = request.resourceType();
      if (response.status() >= 400 && sameOrigin(response.url()) && ['xhr', 'fetch', 'document'].includes(type)) {
        const entry = `${response.status()} ${request.method()} ${pathOf(response.url())}`;
        // 502/503/504 are the environment (gateway/overload), not the screen under test.
        if ([502, 503, 504].includes(response.status())) {
          let menuFrame = false;
          try { menuFrame = request.frame() === current.frame; } catch { /* detached */ }
          rec.server.push({ entry, status: response.status(), path: pathOf(response.url()), document: type === 'document', menuFrame });
        }
        else rec.failed.push(entry);
      }
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (/ERR_BLOCKED_BY_CLIENT|net::ERR_FAILED|Failed to load resource/i.test(text)) return;
      rec.console.push(text.slice(0, 300));
    });
    page.on('pageerror', (error) => rec.console.push(`uncaught: ${String(error?.message || error).slice(0, 300)}`));
    page.on('dialog', async (dialog) => {
      rec.dialogs.push({ kind: dialog.type(), message: dialog.message() });
      await dialog.dismiss().catch(() => {});
    });
  }

  async function login() {
    if (loginState) return loginState;
    if (!baseUrl) {
      loginState = { ok: false, reason: 'portal.baseUrl missing' };
      return loginState;
    }
    await ensureContext();
    try {
      await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      loginState = { ok: false, reason: `unreachable: ${String(error.message).split('\n')[0]}` };
      return loginState;
    }
    const url = new URL(page.url());
    if (url.origin !== origin || /^\/login/.test(url.pathname)) {
      loginState = {
        ok: false,
        reason: 'LOGIN_NEEDED',
        hint: 'node cli/portal-login.mjs',
        statePath,
        hasState: existsSync(statePath),
      };
    } else {
      loginState = { ok: true, url: page.url() };
    }
    return loginState;
  }

  // --- waiting ---------------------------------------------------------------

  function waitForRequest(ms) {
    const start = rec.seq;
    return new Promise((done) => {
      const t = setTimeout(() => { rec.waiters.delete(w); done(false); }, ms);
      const w = () => { if (rec.seq !== start) { clearTimeout(t); rec.waiters.delete(w); done(true); } };
      rec.waiters.add(w);
    });
  }

  async function networkQuiet(quietMs = 200, timeout = actionTimeout) {
    const end = Date.now() + timeout;
    let quietSince = rec.pending.size ? 0 : Date.now();
    while (Date.now() < end) {
      if (rec.pending.size) quietSince = 0;
      else if (!quietSince) quietSince = Date.now();
      else if (Date.now() - quietSince >= quietMs) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }

  // Idle = the menu's own XHR/document requests quiet for 150 ms, no *visible* loading marker,
  // DOM quiet for 80 ms. Capped at portal.idleTimeoutMs (default 4 s): an unmet idle is recorded
  // as observed.idleTimeout, never a failure.
  async function settle() {
    const frame = current.frame;
    const deadline = Date.now() + idleCap;
    const left = () => Math.max(1, deadline - Date.now());
    const unmet = [];
    const pendingText = () => [...rec.pending].slice(0, 3).map((q) => `${q.method()} ${pathOf(q.url())}`).join(', ');
    if (!(await networkQuiet(150, left()))) unmet.push(`network pending: ${pendingText()}`);
    if (frame && !frame.isDetached()) {
      try { await frame.waitForLoadState('domcontentloaded', { timeout: left() }); } catch { unmet.push('document still loading'); }
      const markers = await frame.evaluate(visibleLoadingMarkers).catch(() => []);
      if (markers.length) {
        const gone = await frame.waitForFunction(() => {
          const vis = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0);
          return ![...document.querySelectorAll('[data-ui-state=loading],[aria-busy=true]')].some(vis);
        }, null, { timeout: left(), polling: 50 }).then(() => true, () => false);
        if (!gone) unmet.push(`loading marker visible: ${markers.slice(0, 3).join(', ')}`);
      }
      let quiet = null;
      for (let i = 0; i < 3 && quiet === null; i += 1) {
        quiet = await frame.evaluate(domQuiet, { quietMs: 80, capMs: Math.min(2000, left()) }).catch(() => null);
        if (quiet === null) await frame.waitForLoadState('domcontentloaded', { timeout: left() }).catch(() => {});
      }
      if (quiet === false) unmet.push('dom still mutating');
    }
    if (rec.pending.size && !(await networkQuiet(100, left()))) unmet.push(`network pending: ${pendingText()}`);
    await collectModal();
    if (!unmet.length && !rec.pending.size) rec.settledSeq = rec.seq;
    if (unmet.length) {
      rec.idleTimeout = true;
      rec.idleUnmet.push(...unmet);
      trace(`idle not reached in ${idleCap}ms: ${unmet.join(' | ')}`);
    }
    return unmet.length === 0;
  }

  async function collectModal() {
    for (const f of frames()) {
      for (let i = 0; i < 3; i += 1) {
        const m = await f.evaluate(readAlertModal).catch(() => null);
        if (!m) break;
        rec.dialogs.push(m);
      }
    }
  }

  function frames() {
    const list = [];
    if (current.frame && !current.frame.isDetached()) list.push(current.frame);
    if (page && current.frame !== page.mainFrame()) list.push(page.mainFrame());
    return list;
  }

  // --- opening a menu --------------------------------------------------------

  async function openMenu(tc, { reuse }) {
    const menuCd = String(tc.menuCd);
    if (reuse && current.menuCd === menuCd && current.frame && !current.frame.isDetached() && current.frameUrl) {
      if (current.frame === page.mainFrame()) await page.goto(current.frameUrl, { waitUntil: 'domcontentloaded' });
      else await current.frame.goto(current.frameUrl, { waitUntil: 'domcontentloaded' });
      return;
    }
    current = { menuCd, frame: null, frameUrl: null };
    const mode = portal.openMode || 'dashboard';
    const route = tc.portal?.route;
    if (mode === 'direct' && route) return openDirect(menuCd, route);
    // Isolation: the shell restores every tab it ever opened from sessionStorage
    // ("sales-portal.workspace-tabs.v2", max 30 tabs; beyond that a new menu does not open and
    // the old frames stay). Start each new menu from an empty session so the Nth menu behaves
    // like the first.
    if (page.url().startsWith(origin)) await page.evaluate(() => sessionStorage.clear()).catch(() => {});
    const response = await page.goto(baseUrl + entryPath.replace('{menuCd}', encodeURIComponent(menuCd)), { waitUntil: 'domcontentloaded' });
    // Gateway error on the shell: nothing to look for; the step retry handles it.
    if (response && response.status() >= 500) { current.menuCd = null; return; }
    if (/^\/login/.test(new URL(page.url()).pathname) || new URL(page.url()).origin !== origin) {
      throw Object.assign(new Error('LOGIN_NEEDED'), { blocked: 'login' });
    }
    if (response?.status() === 403 || await isForbidden(page.mainFrame())) throw forbiddenError();
    // Shell toasts (top right) overlap the menu frame and intercept clicks; keep them visible
    // (they are still read for errors) but let pointer events through.
    await page.addStyleTag({ content: '[data-toast-root],[data-toast-root] *{pointer-events:none!important}' }).catch(() => {});
    const keyed = page.locator([
      `iframe[data-workspace-frame][data-tab-key="${menuCd}"]`,
      `iframe[data-workspace-frame][src*="_salesPortalAuditMenuId=${menuCd}&"]`,
      `iframe[data-workspace-frame][src$="_salesPortalAuditMenuId=${menuCd}"]`,
      `iframe[data-workspace-frame][src*="/legacy-menus/${menuCd}?"]`,
      `iframe[data-workspace-frame][src$="/legacy-menus/${menuCd}"]`,
      `iframe[data-workspace-frame][src*="/porting-excluded-menus/${menuCd}"]`,
    ].join(','));
    const activeFrame = page.locator('iframe[data-workspace-frame]:visible');
    // The shell builds its workspace iframe from JS: stop waiting once the shell is loaded and quiet.
    const shellFrame = page.locator('iframe[data-workspace-frame]');
    const shellDone = (async () => {
      await page.waitForLoadState('load', { timeout: idleCap }).catch(() => {});
      await networkQuiet(150, idleCap);
      if (!(await shellFrame.count())) await networkQuiet(150, 1000);
    })();
    const appeared = keyed.first().waitFor({ state: 'attached', timeout: actionTimeout }).then(() => true, () => false);
    await Promise.race([appeared, shellDone]);
    let handle = null;
    if (await keyed.count()) handle = keyed.first();
    else if ((await activeFrame.count()) === 1) {
      // The active tab only, and never one that belongs to another menu.
      const src = (await activeFrame.first().getAttribute('src').catch(() => '')) || '';
      const owner = /[?&]_salesPortalAuditMenuId=([^&#]+)/.exec(src)?.[1] || /\/(?:legacy-menus|porting-excluded-menus)\/(\w+)/.exec(src)?.[1];
      if (!owner || owner === menuCd) handle = activeFrame.first();
    }
    if (!handle) {
      if (!route || tc.navigation) {
        // Navigation (folder) menus open no tab: the shell itself is what there is to observe.
        current.frame = page.mainFrame();
        current.frameUrl = page.url();
        return;
      }
      if (await shellFrame.count()) {
        // A shell without this menu's tab: never observe another menu's frame.
        const notice = (await page.locator('[role=status],[data-ui-component=notice],.workspace-notice').allInnerTexts().catch(() => []))
          .filter((t) => /탭|tab/i.test(t));
        throw new Error(`menu tab not opened${notice.length ? `: ${notice.join(' ').slice(0, 120)}` : ''}`);
      }
      if (route) return openDirect(menuCd, route);
      // The entry page itself is the menu (no shell).
      current.frame = page.mainFrame();
      current.frameUrl = page.url();
      return;
    }
    const element = await handle.elementHandle();
    const frame = await element.contentFrame();
    current.frame = frame;
    await frame.waitForLoadState('domcontentloaded');
    // Wait until the frame leaves about:blank.
    await frame.waitForFunction(() => location.href !== 'about:blank' && document.body, null, { timeout: actionTimeout }).catch(() => {});
    if (await isForbidden(frame)) throw forbiddenError();
    // Menus not ported yet show a placeholder page (/legacy-menus/<cd>, /porting-excluded-menus/<cd>).
    if (/^\/(legacy-menus|porting-excluded-menus)\//.test(pathOf(frame.url()))) {
      throw Object.assign(new Error('not ported (placeholder page)'), { skipped: true });
    }
    current.frameUrl = frame.url();
  }

  const isForbidden = (frame) => frame.evaluate(() => !!document.querySelector('[data-ui-page="error-forbidden"]')).catch(() => false);
  const forbiddenError = () => Object.assign(new Error('no permission (403)'), { blocked: 'permission' });

  async function openDirect(menuCd, route) {
    const u = new URL(route, `${baseUrl}/`);
    if (!u.searchParams.has('embedded')) u.searchParams.set('embedded', 'true');
    if (!u.searchParams.has('_salesPortalAuditMenuId')) u.searchParams.set('_salesPortalAuditMenuId', menuCd);
    const response = await page.goto(u.href, { waitUntil: 'domcontentloaded' });
    if (response && response.status() >= 500) { current.menuCd = null; return; }
    if (response?.status() === 403 || await isForbidden(page.mainFrame())) throw forbiddenError();
    if (/^\/login/.test(new URL(page.url()).pathname)) throw Object.assign(new Error('LOGIN_NEEDED'), { blocked: 'login' });
    current.frame = page.mainFrame();
    current.frameUrl = page.url();
  }

  // --- steps ----------------------------------------------------------------

  function cacheFor(menuCd) {
    if (!caches.has(menuCd)) caches.set(menuCd, new RecipeCache(recipeFile(home, menuCd)));
    return caches.get(menuCd);
  }

  async function locate(tc, kase, step, kind) {
    const cache = cacheFor(String(tc.menuCd));
    const hit = await resolveLabel(frames(), step.label, kind, cache, synonyms);
    if (!hit.found) {
      unresolved.push({ menuCd: String(tc.menuCd), caseId: kase.id, label: step.label, kind, suggestions: hit.suggestions || [] });
      throw Object.assign(new Error(`unresolved label: ${step.label}`), { unresolved: true });
    }
    return { hit, locator: hit.frame.locator(hit.selector).first(), cache, key: `${kind}:${step.label}` };
  }

  async function act(fn) {
    const before = rec.seq;
    await fn();
    if (rec.seq === before) await waitForRequest(250);
    await settle();
  }

  async function doFill(tc, kase, step) {
    const { hit, locator } = await locate(tc, kase, step, 'field');
    let value = step.value ?? '';
    // Composite "date type select + from/to dates": a date value addressed to the select (or any
    // non-date control) goes to the date inputs next to it; `step.option` picks the select value.
    if (looksLikeDate(value) && !['date', 'month', 'datetime-local'].includes(hit.type)) {
      const ends = await hit.frame.evaluate(nearbyDateInputs, hit.selector);
      if (ends.length) {
        if (step.option !== undefined && hit.tag === 'select') await selectNative(locator, hit, String(step.option));
        const [from, to] = String(value).split(/\s*~\s*/);
        const type = ends[0].type;
        await fillValue(hit.frame.locator(ends[0].selector).first(), type, from, `${step.label} (from)`);
        if (ends.length > 1) await fillValue(hit.frame.locator(ends[ends.length - 1].selector).first(), type, to ?? from, `${step.label} (to)`);
        return;
      }
    }
    if (hit.tag === 'select') return selectNative(locator, hit, String(value));
    if (hit.type === 'checkbox' || hit.type === 'radio') return locator.setChecked(truthy(value));
    // Date range "a~b": fill both ends of a range component.
    const range = String(value).split(/\s*~\s*/);
    if (range.length === 2 && ['date', 'month'].includes(hit.type)) {
      const to = await hit.frame.evaluate((sel) => {
        const el = document.querySelector(sel);
        const group = el?.closest('[data-ui-component=date-range],.xpf-date-range-field,[role=group]');
        const ends = group ? [...group.querySelectorAll('input[type=date],input[type=month]')] : [];
        if (ends.length < 2) return null;
        const last = ends[ends.length - 1];
        return last.id ? `#${CSS.escape(last.id)}` : last.name ? `input[name="${CSS.escape(last.name)}"]` : null;
      }, hit.selector);
      await fillValue(locator, hit.type, range[0], `${step.label} (from)`);
      if (to) await fillValue(hit.frame.locator(to).first(), hit.type, range[1], `${step.label} (to)`);
      return;
    }
    if (['date', 'month', 'datetime-local'].includes(hit.type)) value = normalizeDateValue(value, hit.type);
    if (await isMemberLookup(locator)) {
      await selectMember(locator, step.label, String(value));
      return;
    }
    await fillValue(locator, hit.type, value, step.label);
  }

  // --- member lookup (member-id-search component) -----------------------------
  // The server ignores a typed member ID unless it was chosen: the component keeps a hidden
  // `<idName>Selection` input equal to the ID only after a selection (Enter on an exact match,
  // or a row picked in the member dialog); otherwise the form submits an empty memberId.

  const isMemberLookup = (locator) => locator.evaluate((e) => e.hasAttribute('data-member-id-search-id')
    && !!e.closest('[data-member-id-search-component]')
    && e.closest('[data-member-id-search-component]').getAttribute('data-member-id-search-mode') !== 'like').catch(() => false);

  const memberSelected = (locator, value) => locator.evaluate((e, v) => {
    const form = e.form || e.closest('form') || document;
    const name = e.name || 'memberId';
    const sel = form.querySelector(`input[name="${CSS.escape(name)}Selection"]`) || form.querySelector('[data-member-selection]');
    const root = e.closest('[data-member-id-search-component]');
    const nameField = root?.querySelector('[data-member-id-search-name]');
    return {
      selected: String(sel?.value ?? '').trim().toLowerCase() === String(v).trim().toLowerCase()
        && String(e.value).trim().toLowerCase() === String(v).trim().toLowerCase(),
      id: e.value,
      name: nameField?.value ?? '',
    };
  }, value).catch(() => ({ selected: false }));

  async function selectMember(locator, label, value) {
    await locator.fill(value);
    await act(() => locator.press('Enter'));
    let state = await memberSelected(locator, value);
    if (!state.selected) {
      // Several candidates: the member dialog is open (possibly moved to the shell); pick the exact ID.
      for (const f of frames()) {
        const rows = f.locator('[data-member-dialog] [data-member-result-body] tr[data-member-index]:visible');
        const n = await rows.count().catch(() => 0);
        if (!n) continue;
        const cells = await rows.evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((c) => c.textContent.trim().toLowerCase())));
        const index = cells.findIndex((cs) => cs.includes(value.trim().toLowerCase()));
        if (index >= 0) await act(() => rows.nth(index).dblclick());
        break;
      }
      state = await memberSelected(locator, value);
    }
    if (!state.selected) {
      // Leave no dialog open for the following steps.
      for (const f of frames()) {
        const close = f.locator('[data-member-dialog] [data-member-dialog-close]:visible').first();
        if (await close.count()) await close.click().catch(() => {});
      }
      throw new Error(`lookup not selected: ${label} ${value}`);
    }
    rec.filled.push({ label, locator, value, member: true });
  }

  async function fillValue(locator, type, value, label = '') {
    if (['date', 'month'].includes(type)) value = normalizeDateValue(value, type);
    const state = await locator.evaluate((e) => ({ locked: Boolean(e.readOnly || e.disabled), value: e.value ?? '' })).catch(() => null);
    if (state?.locked) {
      // Read-only/disabled field: fine when it already shows the value, otherwise fail fast.
      const n = (t) => String(t).normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
      if (n(state.value) === n(value) || (n(value) && n(state.value).includes(n(value)))) return;
      throw new Error(`read-only field shows "${state.value}", wanted "${value}"`);
    }
    if (String(value).trim() === '' && await clearLookup(locator)) {
      rec.filled.push({ label: label || '(clear)', locator, value: '', picked: false });
      return;
    }
    await locator.fill(String(value));
    const picked = await pickLookupOption(locator, String(value));
    if (!picked) await locator.dispatchEvent('change').catch(() => {});
    // Read back: the page may reformat (commas, dashes) but must keep the value.
    const actual = await locator.inputValue().catch(() => null);
    if (actual !== null && !sameValue(actual, value, picked)) {
      throw new Error(`fill not applied: ${label || value} (shows "${actual}")`);
    }
    rec.filled.push({ label: label || String(value), locator, value: String(value), picked });
  }

  function sameValue(actual, wanted, loose) {
    const n = (t) => String(t ?? '').normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    return n(actual) === n(wanted) || (loose && n(wanted) && n(actual).includes(n(wanted)));
  }

  // Before a click: every value filled in this case must still be on screen.
  async function verifyFilled() {
    for (const f of rec.filled) {
      if (f.member) {
        const state = await memberSelected(f.locator, f.value);
        if (!state.selected) throw new Error(`lookup not selected: ${f.label} ${f.value} (cleared before click)`);
        continue;
      }
      const actual = await f.locator.inputValue().catch(() => null);
      if (actual !== null && !sameValue(actual, f.value, f.picked)) {
        throw new Error(`fill not applied: ${f.label} (now "${actual}")`);
      }
    }
  }

  // Empty value on a code lookup (a preset such as Rep): use its clear button, then check that
  // both the display and the hidden code are empty.
  async function clearLookup(locator) {
    const inLookup = await locator.evaluate((e) => !!e.closest('[data-code-lookup]')).catch(() => false);
    if (!inLookup) return false;
    const root = locator.locator('xpath=ancestor::*[@data-code-lookup][1]');
    const clear = root.locator('[data-code-lookup-clear]').first();
    if (await clear.isVisible().catch(() => false)) await clear.click();
    else { await locator.fill(''); await locator.dispatchEvent('change').catch(() => {}); }
    const state = await root.evaluate((r) => ({
      display: r.querySelector('[data-code-lookup-display]')?.value ?? '',
      code: r.querySelector('[data-code-lookup-code]')?.value ?? '',
    })).catch(() => ({ display: '?', code: '?' }));
    if (state.display.trim() || state.code.trim()) throw new Error(`fill not applied: lookup still shows "${state.display || state.code}"`);
    await locator.press('Escape').catch(() => {});
    return true;
  }

  // Code lookups (span[data-code-lookup] > input[data-code-lookup-display]) only take a value when
  // an option button is chosen; typed text alone leaves the hidden code empty.
  async function pickLookupOption(locator, value) {
    const isLookup = await locator.evaluate((el) => !!el.closest('[data-code-lookup]')
      && (el.hasAttribute('data-code-lookup-display') || el.getAttribute('role') === 'combobox')).catch(() => false);
    if (!isLookup) return false;
    const root = locator.locator('xpath=ancestor::*[@data-code-lookup][1]');
    const options = root.locator('[data-code-lookup-option]:visible');
    await options.first().waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
    const texts = await options.allTextContents().catch(() => []);
    const n = (s) => String(s).normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    const want = n(value);
    let index = texts.findIndex((t) => n(t) === want);
    if (index < 0) index = texts.findIndex((t) => n(t).startsWith(want));
    if (index < 0) index = texts.findIndex((t) => n(t).includes(want));
    if (index < 0) {
      await locator.press('Escape').catch(() => {});
      throw new Error(`lookup option not found: ${value}${texts.length ? ` (have: ${texts.slice(0, 8).join(', ')})` : ''}`);
    }
    await options.nth(index).click();
    return true;
  }

  async function doSelect(tc, kase, step) {
    const { hit, locator } = await locate(tc, kase, step, 'select');
    const value = String(step.value ?? '');
    if (hit.type === 'radio' || hit.type === 'checkbox') {
      // A radio/checkbox group used as a choice: tick the member whose label matches the value.
      const pick = await hit.frame.evaluate(({ sel, value }) => {
        const n = (t) => String(t ?? '').normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
        const el = document.querySelector(sel);
        if (!el) return null;
        const scope = el.closest('fieldset,[role=group],[role=radiogroup],.xpf-search-field,td,div') || document;
        const group = el.name ? [...document.querySelectorAll(`input[name="${CSS.escape(el.name)}"]`)] : [...scope.querySelectorAll(`input[type=${el.type}]`)];
        const text = (i) => n((i.labels?.[0]?.textContent) || i.getAttribute('aria-label') || i.parentElement?.textContent || i.value);
        const target = group.find((i) => text(i) === n(value)) || group.find((i) => n(i.value) === n(value)) || group.find((i) => n(value) && text(i).includes(n(value)));
        if (!target) return { have: group.map((i) => (i.labels?.[0]?.textContent || i.value).trim()).slice(0, 10) };
        document.querySelectorAll('[data-bpqa-target]').forEach((e) => e.removeAttribute('data-bpqa-target'));
        target.setAttribute('data-bpqa-target', '1');
        return { ok: true };
      }, { sel: hit.selector, value });
      if (!pick?.ok) throw new Error(`option not found: ${value}${pick?.have ? ` (have: ${pick.have.join(', ')})` : ''}`);
      const target = hit.frame.locator('[data-bpqa-target="1"]').first();
      await target.setChecked(true, { force: !(await target.isVisible()) });
      return;
    }
    if (hit.tag !== 'select') {
      // Lookup / combobox input: type the text and pick the matching option.
      await fillValue(locator, hit.type, value, step.label);
      return;
    }
    await selectNative(locator, hit, value);
  }

  // Native <select>; the admin hides some behind a lookup (aria-hidden), so force when not visible.
  async function selectNative(locator, hit, value) {
    const force = !hit.visible;
    if (await locator.isDisabled().catch(() => false)) {
      // A disabled select already showing the wanted value is fine (e.g. "-전체-" before a parent choice).
      const shown = await locator.evaluate((el) => el.selectedOptions[0]?.textContent.trim() || '').catch(() => '');
      const n0 = (s) => String(s).normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
      if (n0(shown) === n0(value)) return;
      throw new Error(`disabled: ${hit.matchedText || value} (shows ${shown})`);
    }
    // Read the options once and pick: exact label, exact value, normalised label, containment.
    const options = await locator.evaluate((el) => [...el.options].map((o) => ({ v: o.value, t: o.textContent.trim() })));
    const n = (s) => String(s).normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    const blank = String(value).trim() === '';
    const match = blank
      // Clearing a preset: the empty-value option, else the "전체"/"선택" placeholder.
      ? options.find((o) => o.v === '') || options.find((o) => /^[-\s]*(전체|선택)/.test(o.t))
      : options.find((o) => o.t === value) || options.find((o) => o.v === value)
      || options.find((o) => n(o.t) === n(value)) || options.find((o) => n(value) && n(o.t).includes(n(value)));
    if (!match) throw new Error(`option not found: ${value} (have: ${options.map((o) => o.t.trim()).slice(0, 12).join(', ')})`);
    await locator.selectOption(match.v, { force, timeout: Math.min(actionTimeout, 5000) });
  }

  async function doCheck(tc, kase, step) {
    const { locator } = await locate(tc, kase, step, 'check');
    const want = truthy(step.value ?? true);
    const disabled = await locator.isDisabled().catch(() => false);
    if (disabled) {
      if ((await locator.isChecked()) === want) return;
      throw new Error(`checkbox disabled: ${step.label}`);
    }
    await locator.setChecked(want, { force: !(await locator.isVisible()) });
  }

  // Buttons that are only verified, never clicked: downloads/excel/print/bug report/logout, and a
  // main-page 닫기 (it closes the workspace tab and destroys the page for the following cases).
  // A 닫기 inside an open dialog is clicked normally.
  function verifyOnlyReason(hit, label) {
    const hay = `${hit.uiAction || ''} ${hit.href || ''}`;
    if (UNSAFE_ACTION.test(hay) || UNSAFE_TEXT.test(hit.text || '') || UNSAFE_TEXT.test(label)) return 'download/unsafe';
    const closeLike = /^(닫기|창닫기|close)$/i.test(String(label).trim()) || /^(닫기|창닫기)$/.test(String(hit.text || '').trim())
      || /(^|-)close$/.test(hit.uiAction || '');
    if (closeLike && !hit.inDialog) return 'closes menu tab';
    return null;
  }

  async function verifyOnly(locator, label, why) {
    const visible = await locator.isVisible().catch(() => false);
    if (!visible) throw new Error(`not visible: ${label}`);
    rec.notClicked.push(`${label} (${why})`);
  }

  async function doClick(tc, kase, step, dbl = false) {
    const rowMatch = /^(?:row|행)\s*:?\s*(\d+)$|^(첫\s*(?:번째)?\s*행)$/i.exec(String(step.label || ''));
    if (rowMatch) {
      const n = rowMatch[1] ? Number(rowMatch[1]) : 1;
      const row = current.frame.locator('table tbody tr:not([data-empty-row]):not([data-xpf-grid-virtual-spacer]):visible').nth(n - 1);
      await act(() => (dbl ? row.locator('td').first().dblclick() : row.locator('td').first().click()));
      return;
    }
    if (step.in === 'grid' || step.in === 'row') {
      const cell = await markGridCell(step.label, Number(step.row || 1));
      const info = await cell.evaluate((e) => ({ text: e.textContent.trim(), href: e.getAttribute('href') || '', uiAction: e.getAttribute('data-ui-action') || '', inDialog: true }));
      const why = verifyOnlyReason(info, step.label);
      if (why) return verifyOnly(cell, step.label, why);
      await act(() => (dbl ? cell.dblclick() : cell.click()));
      return;
    }
    const { hit, locator } = await locate(tc, kase, step, dbl ? 'any' : 'action');
    hit.inDialog = await locator.evaluate((e) => !!e.closest('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]'))
      .catch(() => Boolean(hit.inDialog));
    const why = verifyOnlyReason(hit, step.label);
    if (why) return verifyOnly(locator, step.label, why);
    if (await locator.isDisabled().catch(() => false)) throw new Error(`disabled: ${step.label}`);
    await verifyFilled();
    await act(() => (dbl ? locator.dblclick() : locator.click()));
  }

  // `{ "label": "<column>", "in": "grid", "row": 1 }` addresses the cell of a data row in that
  // column (its link/button when it has one), not the header.
  async function markGridCell(column, row) {
    const frame = current.frame;
    const marked = await frame.evaluate(({ column, row }) => {
      const n = (s) => String(s ?? '').normalize('NFKC').replace(/[↕↑↓▲▼△▽⇅⇵]/g, '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
      document.querySelectorAll('[data-bpqa-target]').forEach((e) => e.removeAttribute('data-bpqa-target'));
      for (const table of document.querySelectorAll('table')) {
        const head = table.tHead?.rows[table.tHead.rows.length - 1];
        if (!head) continue;
        const idx = [...head.cells].findIndex((c) => n(c.textContent) === n(column));
        if (idx < 0) continue;
        const rows = [...table.tBodies].flatMap((b) => [...b.rows])
          .filter((r) => !r.hasAttribute('data-empty-row') && !r.dataset.xpfGridVirtualSpacer && !r.hidden
            && !(r.cells.length === 1 && (r.cells[0].colSpan > 1 || r.cells[0].classList.contains('xpf-empty')))
            && r.cells.length > idx);
        const cell = rows[row - 1]?.cells[idx];
        if (!cell) return 'no row';
        const target = cell.querySelector('a,button,[role=button],[data-iframe-view-dialog-url]') || cell;
        target.setAttribute('data-bpqa-target', '1');
        return 'ok';
      }
      return 'no column';
    }, { column, row });
    if (marked !== 'ok') throw new Error(`grid cell ${marked}: ${column} row ${row}`);
    return frame.locator('[data-bpqa-target="1"]').first();
  }

  async function doPress(tc, kase, step) {
    const key = step.key || step.value || 'Enter';
    if (step.label) {
      const { locator } = await locate(tc, kase, step, 'any');
      await act(() => locator.press(key));
    } else {
      await act(() => page.keyboard.press(key));
    }
  }

  async function doClosePopup(tc, kase, step) {
    if (step.label) return doClick(tc, kase, step);
    for (const f of frames()) {
      const btn = f.locator([
        'dialog[open] [data-iframe-view-dialog-close]', 'dialog[open] .xpf-dialog-close',
        'dialog[open] [data-ui-part=header-close]', 'dialog[open] [data-ui-action$=close]',
      ].join(',')).first();
      if (await btn.count()) { await act(() => btn.click()); return; }
    }
    await act(() => page.keyboard.press('Escape'));
  }

  async function runStep(tc, kase, step) {
    switch (step.do) {
      case 'open': return openMenu(tc, { reuse: true }).then(settle);
      case 'fill': return doFill(tc, kase, step);
      case 'select': return doSelect(tc, kase, step);
      case 'check': return doCheck(tc, kase, step);
      case 'click': return doClick(tc, kase, step);
      case 'dblclick': return doClick(tc, kase, step, true);
      case 'press': return doPress(tc, kase, step);
      // Already idle after the previous step and nothing new started: no second wait.
      case 'waitIdle': return rec.settledSeq === rec.seq && !rec.pending.size ? undefined : settle();
      case 'openPopup': {
        await doClick(tc, kase, step);
        const anyOpen = frames().map((f) => f.locator('dialog[open],[role=dialog]:visible').first());
        await Promise.any(anyOpen.map((l) => l.waitFor({ state: 'visible', timeout: Math.min(actionTimeout, 6000) }))).catch(() => {
          throw new Error(`popup did not open: ${step.label}`);
        });
        return settle();
      }
      case 'closePopup': return doClosePopup(tc, kase, step);
      default: throw Object.assign(new Error(`unknown step: ${step.do}`), { unsure: true });
    }
  }

  // --- observation and checks -----------------------------------------------

  async function observe() {
    const out = { rows: null, columns: [], texts: [], errors: [], totals: [] };
    // Read the grid only once it has left its loading state (bounded by the idle cap).
    const menuFrame = frames()[0];
    if (menuFrame) {
      await menuFrame.waitForFunction(() => {
        const vis = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0);
        return ![...document.querySelectorAll('[data-ui-state=loading],[aria-busy=true]')].some(vis);
      }, null, { timeout: idleCap, polling: 50 }).catch(() => { rec.idleTimeout = true; });
    }
    const states = [];
    for (const [i, f] of frames().entries()) {
      const s = await f.evaluate(readPageState, { errorText: ERROR_TEXT.source, menu: i === 0 }).catch(() => null);
      if (s) states.push(s);
    }
    const menu = states[0];
    if (menu) {
      out.rows = menu.hasGrid ? menu.rows : null;
      out.rowCounts = { ...menu.rowCounts, response: null };
      out.columns = menu.columns;
      out.totals = menu.totals;
      if (menu.head?.length) out.head = menu.head;
    }
    for (const s of states) {
      s.texts.forEach((t) => !out.texts.includes(t) && out.texts.push(t));
      s.errors.forEach((e) => out.errors.push(e));
    }
    rec.dialogs.forEach((d) => out.errors.push(`${d.kind}: ${d.message}`));
    rec.failed.forEach((f) => out.errors.push(`http ${f}`));
    rec.console.forEach((c) => out.errors.push(`console: ${c}`));
    out.texts = out.texts.slice(0, 40);
    if (!out.totals.length) delete out.totals;
    return out;
  }

  async function textVisible(text) {
    for (const f of frames()) {
      const loc = f.getByText(text, { exact: false });
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(n, 5); i += 1) {
        if (await loc.nth(i).isVisible().catch(() => false)) return true;
      }
    }
    if (rec.dialogs.some((d) => d.message.includes(text))) return true;
    // PRD spacing often differs ("JK 영업활동가능여부" vs "JK영업활동가능여부"): compare without whitespace.
    const squeezed = String(text).replace(/\s+/g, '');
    for (const f of frames()) {
      const hit = await f.evaluate((t) => document.body.innerText.replace(/\s+/g, '').includes(t), squeezed).catch(() => false);
      if (hit) return true;
    }
    return false;
  }

  async function check(expect, observed) {
    switch (expect.type) {
      case 'noError': {
        const errs = observed.errors;
        return { type: 'noError', ok: errs.length === 0, actual: errs.slice(0, 10), expected: 'no error' };
      }
      case 'visible': {
        const ok = await textVisible(expect.text);
        return { type: 'visible', ok, actual: ok ? expect.text : null, expected: expect.text };
      }
      case 'columns': {
        const have = observed.columns;
        const n = (s) => String(s).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
        const hn = have.map(n);
        const aliased = [];
        const canon = (c) => {
          if (hn.includes(n(c))) return n(c);
          const alt = (columnAliases[c] || []).map(n).find((a) => hn.includes(a));
          if (alt) { aliased.push(`${c}=${alt}`); return alt; }
          return n(c);
        };
        if (expect.exact) {
          const ok = hn.length === expect.exact.length && expect.exact.every((c, i) => canon(c) === hn[i]);
          return { type: 'columns', ok, actual: have, expected: { exact: expect.exact }, ...(aliased.length ? { aliased } : {}) };
        }
        const wanted = expect.includes || expect.order || [];
        const missing = wanted.filter((c) => !hn.includes(canon(c)));
        let ok = missing.length === 0;
        if (ok && (expect.order || expect.ordered)) {
          let pos = -1;
          ok = wanted.every((c) => { const i = hn.indexOf(canon(c), pos + 1); if (i < 0) return false; pos = i; return true; });
        }
        return {
          type: 'columns', ok, actual: have,
          expected: { includes: wanted, ...(expect.order || expect.ordered ? { ordered: true } : {}) },
          ...(missing.length ? { missing } : {}), ...(aliased.length ? { aliased: [...new Set(aliased)] } : {}),
        };
      }
      case 'rows': {
        const actual = observed.rows;
        const ok = actual === null ? null : compare(actual, expect.op || '>=', Number(expect.value));
        return { type: 'rows', ok, actual, expected: `${expect.op || '>='}${expect.value}` };
      }
      case 'parity':
        return null; // judge.mjs owns parity
      default:
        return { type: expect.type, ok: null, actual: null, expected: 'unsupported expectation' };
    }
  }

  async function screenshot(kase) {
    const name = `${kase.id}-portal-1.png`;
    try {
      await page.screenshot({ path: join(shotsDir, name), fullPage: false, timeout: 5000, animations: 'disabled' });
      return [`shots/${name}`];
    } catch {
      return [];
    }
  }

  // --- case -----------------------------------------------------------------

  // 502/503/504 mean the shared DEV server is overloaded or restarting. Retry the step's
  // navigation/request once after 1.5 s; a second 5xx blocks the case as `server <status> <path>`.
  async function runStepWithRetry(tc, kase, step) {
    for (let attempt = 0; ; attempt += 1) {
      const mark = rec.server.length;
      let error = null;
      try { await runStep(tc, kase, step); } catch (e) { error = e; }
      const fresh = rec.server.slice(mark);
      if (!fresh.length || rec.writeOk) {
        if (error) throw error;
        return;
      }
      const first = fresh[0];
      if (attempt >= 1) throw Object.assign(new Error(`${first.status} ${first.path}`), { blocked: 'server' });
      trace(`${kase.id} ${first.entry}: retry in 1500ms`);
      await new Promise((r) => setTimeout(r, 1500));
      rec.server.length = mark;
      if (step.do === 'open' || fresh.some((f) => f.document && !f.menuFrame)) {
        current = { menuCd: null, frame: null, frameUrl: null }; // reopen from the shell
      } else if (fresh.some((f) => f.document && f.menuFrame) && current.frame && !current.frame.isDetached()) {
        // The menu frame navigated to an error document: repeat that navigation and stop.
        const mark2 = rec.server.length;
        await current.frame.goto(current.frame.url(), { waitUntil: 'domcontentloaded' }).catch(() => {});
        await settle();
        const again = rec.server.slice(mark2);
        if (again.length) throw Object.assign(new Error(`${again[0].status} ${again[0].path}`), { blocked: 'server' });
        return;
      }
    }
  }

  async function runCase(tc, kase) {
    const startedAt = new Date();
    const t0 = Date.now();
    const base = { runId, menuCd: String(tc.menuCd), caseId: kase.id, target: 'portal' };
    const line = (verdict, reason, extra = {}) => ({
      ...base, verdict, reason, checks: [], observed: { rows: null, columns: [], texts: [], errors: [] }, shots: [],
      ...extra, ms: Date.now() - t0, startedAt: startedAt.toISOString(), judgedBy: 'machine',
    });

    if (Array.isArray(kase.targets) && !kase.targets.includes('portal')) return line('skipped', 'target not applicable');
    if (isWriteCase(tc, kase) && !writeAllowed(config, tc, kase)) return line('blocked', 'write scope');
    const denied = denyKind(config, tc, kase);
    if (denied && isWriteCase(tc, kase)) return line('blocked', `write scope: denyKinds (${denied})`);

    if (forbiddenMenus.has(String(tc.menuCd))) return line('blocked', 'no permission (403)');
    if (unportedMenus.has(String(tc.menuCd))) return line('skipped', 'not ported (placeholder page)');
    const state = await login();
    if (!state.ok) return line('blocked', state.reason === 'LOGIN_NEEDED' ? 'login: LOGIN_NEEDED' : `login: ${state.reason}`);
    await ensureContext(); // pool workers receive a shared login state and start without a context

    rec = newRec();
    rec.writeOk = writeAllowed(config, tc, kase);
    let failure = null;
    let blockedReason = null;
    let unsureReason = null;
    let skippedReason = null;
    const steps = kase.steps || [];
    try {
      if (current.menuCd !== String(tc.menuCd) && steps[0]?.do !== 'open') {
        await openMenu(tc, { reuse: false });
        await settle();
      }
      for (const [i, step] of steps.entries()) {
        try {
          const ts = Date.now();
          rec.step = i;
          await runStepWithRetry(tc, kase, step);
          trace(`${kase.id} step ${step.do} ${step.label ?? ''} ${Date.now() - ts}ms`);
        } catch (error) {
          error.stepIndex = i;
          throw error;
        }
      }
    } catch (error) {
      const at = error.stepIndex !== undefined ? `step ${error.stepIndex + 1} ${steps[error.stepIndex]?.do}: ` : '';
      const msg = String(error?.message || error).split('\n')[0].slice(0, 200);
      if (error.skipped) {
        skippedReason = msg;
        unportedMenus.add(String(tc.menuCd));
        current = { menuCd: null, frame: null, frameUrl: null };
      } else if (error.blocked === 'permission') {
        blockedReason = 'no permission (403)';
        forbiddenMenus.add(String(tc.menuCd)); // decided once per menu: later cases skip at once
        current = { menuCd: null, frame: null, frameUrl: null };
      } else if (error.blocked === 'server') blockedReason = `server ${msg}`;
      else if (error.blocked) blockedReason = error.blocked === 'login' ? 'login: LOGIN_NEEDED' : `${error.blocked}: ${msg}`;
      else if (error.unresolved || error.unsure) unsureReason = `${at}${msg}`;
      else failure = `${at}${msg}`;
      if (error.stepIndex !== undefined) {
        // Drop the cached selector of the failing step; it is re-resolved next time.
        const step = steps[error.stepIndex];
        if (step?.label) cacheFor(String(tc.menuCd)).delete(`${kindForStep(step.do)}:${step.label}`);
      }
    }

    let observed = { rows: null, columns: [], texts: [], errors: [] };
    const tObs = Date.now();
    try { observed = await observe(); } catch (error) { observed.errors.push(`observe: ${error.message}`); }
    if (rec.blocked.length) {
      observed.errors.push(...rec.blocked.map((b) => `blocked write ${b.method} ${b.url}`));
      if (!blockedReason) blockedReason = `write scope: ${rec.blocked[0].method} ${rec.blocked[0].url}`;
    }
    if (rec.server.length) {
      // A 5xx that arrived outside a retried step (late request): environment, not the screen.
      observed.errors.push(...rec.server.map((f) => `http ${f.entry}`));
      if (!blockedReason) blockedReason = `server ${rec.server[0].status} ${rec.server[0].path}`;
    }
    const alerts = [...rec.dialogs.map((d) => d.message),
      ...observed.errors.filter((e) => /^(alert|state=error): /.test(e)).map((e) => e.replace(/^(alert|state=error): /, ''))]
      .filter((t, i, a) => t && a.indexOf(t) === i);
    if (alerts.length) observed.alerts = alerts;
    if (rec.idleTimeout) observed.idleTimeout = true;
    if (rec.notClicked.length) observed.notClicked = rec.notClicked;
    await Promise.allSettled(rec.responseReads);
    const request = searchRequest();
    if (request) observed.request = request;
    if (observed.rowCounts) {
      // rows by priority: server total > count text > aria-rowcount > DOM rows. Disagreement is
      // recorded, not failed (paged/virtual grids legitimately show fewer DOM rows).
      const counts = { ...observed.rowCounts, response: typeof request?.total === 'number' ? request.total : null };
      observed.rowCounts = counts;
      const chosen = [counts.response, counts.text, counts.aria, counts.dom].find((v) => typeof v === 'number');
      if (chosen !== undefined) observed.rows = chosen;
      const distinct = new Set([counts.response, counts.text, counts.aria, counts.dom].filter((v) => typeof v === 'number'));
      if (distinct.size > 1) observed.rowCountConflict = true;
    }

    const checks = [];
    if (!blockedReason && !skippedReason) {
      for (const expect of kase.expect || []) {
        const c = await check(expect, observed).catch((error) => ({ type: expect.type, ok: null, actual: String(error.message), expected: '' }));
        if (c) checks.push(c);
      }
    }
    trace(`${kase.id} observe+checks ${Date.now() - tObs}ms`);
    const tShot = Date.now();
    const shots = await screenshot(kase);
    trace(`${kase.id} screenshot ${Date.now() - tShot}ms`);
    cacheFor(String(tc.menuCd)).save();

    let verdict;
    let reason;
    if (skippedReason) { verdict = 'skipped'; reason = skippedReason; }
    else if (blockedReason) { verdict = 'blocked'; reason = blockedReason; }
    else if (failure) { verdict = 'fail'; reason = alerts.length ? `alert: ${alerts[0]}; ${failure}` : failure; }
    else if (checks.some((c) => c.ok === false)) {
      verdict = 'fail';
      reason = checks.filter((c) => c.ok === false).map((c) => `${c.type} ${c.type === 'rows' ? `${c.actual} !${c.expected}` : 'failed'}`).join('; ');
      if (alerts.length) reason = `alert: ${alerts[0]}; ${reason}`;
    } else if (unsureReason) { verdict = 'unsure'; reason = unsureReason; }
    else if (checks.some((c) => c.ok === null)) { verdict = 'unsure'; reason = checks.filter((c) => c.ok === null).map((c) => `${c.type} undetermined`).join('; '); }
    else { verdict = 'pass'; reason = 'ok'; }

    // A crashed page cannot be reused: reopen next time.
    if (failure && /Target closed|crash/i.test(failure)) current = { menuCd: null, frame: null, frameUrl: null };

    return {
      ...base, verdict, reason, checks, observed, shots,
      ms: Date.now() - t0, startedAt: startedAt.toISOString(), judgedBy: 'machine',
    };
  }

  async function close() {
    for (const c of caches.values()) c.save();
    await context?.close().catch(() => {});
    if (ownsBrowser) await browser?.close().catch(() => {});
    context = null;
    page = null;
  }

  return { login, runCase, close, unresolved, get page() { return page; }, statePath };
}

const trace = process.env.BPQA_TRACE ? (m) => process.stderr.write(`[portal] ${m}\n`) : () => {};

function truthy(v) {
  if (typeof v === 'boolean') return v;
  return /^(true|y|yes|1|on|checked|체크|예|사용)$/i.test(String(v).trim());
}

function compare(a, op, b) {
  switch (op) {
    case '>=': return a >= b;
    case '>': return a > b;
    case '<=': return a <= b;
    case '<': return a < b;
    case '==': case '=': case '===': return a === b;
    case '!=': return a !== b;
    default: return null;
  }
}

/**
 * Runs many (tc, case) jobs: one browser, `workers` contexts sharing the saved login state.
 * Cases of one menu stay on one worker, in order, so the menu page is reused.
 * jobs: [{ tc, kase }]; returns { results, login, unresolved }.
 */
export async function runPortalPool(config, runDir, jobs, opts = {}) {
  const workers = Math.max(1, Number(opts.workers ?? config.portal?.workers ?? 2) || 2);
  const browser = opts.browser || await launchBrowser(config, { headless: opts.headless });
  const groups = new Map();
  for (const job of jobs) {
    const key = String(job.tc.menuCd);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  const queue = [...groups.values()];
  const results = [];
  const first = await createPortalRunner(config, runDir, { ...opts, browser });
  const loginState = await first.login();
  const n = Math.min(workers, Math.max(1, queue.length));
  const runners = [first];
  for (let i = 1; i < n; i += 1) {
    runners.push(await createPortalRunner(config, runDir, { ...opts, browser, loginState }));
  }
  await Promise.all(runners.map(async (runner) => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      for (const { tc, kase } of group) {
        const result = await runner.runCase(tc, kase);
        results.push(result);
        await opts.onResult?.(result);
      }
    }
  }));
  const unresolved = runners.flatMap((r) => r.unresolved);
  await Promise.all(runners.map((r) => r.close()));
  if (!opts.browser) await browser.close().catch(() => {});
  return { results, login: loginState, unresolved };
}

/** Reads a saved storage state path without touching the network (for `bpqa doctor`). */
export function portalLoginStatus(config, home) {
  const path = portalStatePath(config, home);
  if (!existsSync(path)) return { ok: false, reason: 'LOGIN_NEEDED', statePath: path };
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    return { ok: true, statePath: path, cookies: (state.cookies || []).length, savedDir: dirname(path) };
  } catch {
    return { ok: false, reason: 'state unreadable', statePath: path };
  }
}
