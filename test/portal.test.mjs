// Portal runner against a tiny synthetic admin page (no real hosts, no real PRD text).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortalRunner, looksLikeDate, normalizeDateValue, runPortalPool, writeAllowed } from '../cli/lib/portal.mjs';
import { exactLabel, normalizeLabel } from '../cli/lib/portal-resolve.mjs';

// Imitates the real shell: tabs persist in sessionStorage and are all restored; only the active
// tab's iframe is visible; beyond MAX_TABS a new menu does not open (a notice is shown instead).
const SHELL = (menuCd) => `<!doctype html><html lang="ko"><body>
<nav><a href="/dashboard?menuCd=1">메뉴</a></nav>
<p role="status" id="notice"></p>
<div class="tabs" id="panels"></div>
<script>
  const MAX_TABS = 2;
  const key = 'fixture.workspace-tabs';
  const state = JSON.parse(sessionStorage.getItem(key) || '{"tabs":[],"active":""}');
  if (!state.tabs.includes('${menuCd}')) {
    if (state.tabs.length >= MAX_TABS) document.getElementById('notice').textContent = '탭을 더 열 수 없습니다.';
    else { state.tabs.push('${menuCd}'); state.active = '${menuCd}'; }
  } else state.active = '${menuCd}';
  sessionStorage.setItem(key, JSON.stringify(state));
  for (const cd of state.tabs) {
    const f = document.createElement('iframe');
    f.dataset.workspaceFrame = ''; f.dataset.tabKey = 'tab-' + cd; // tab keys need not equal menuCd
    f.style.cssText = 'width:1400px;height:800px;display:' + (cd === state.active ? 'block' : 'none');
    f.src = '/menu/' + cd + '?embedded=true&_salesPortalAuditMenuId=' + cd;
    document.getElementById('panels').append(f);
  }
</script>
<dialog data-ui-component="alert-modal" role="alertdialog">
  <p data-ui-part="message"></p>
  <button type="button" data-alert-modal-cancel data-ui-action="cancel" hidden>취소</button>
  <button type="button" data-alert-modal-confirm data-ui-action="confirm">확인</button>
</dialog>
<script>
  const modal = document.querySelector('[data-ui-component=alert-modal]');
  modal.querySelector('[data-alert-modal-confirm]').onclick = () => modal.close();
  window.salesPortalAlert = (m) => { modal.querySelector('[data-ui-part=message]').textContent = m; modal.showModal(); };
</script></body></html>`;

const MENU = (menuCd) => `<!doctype html><html lang="ko"><body data-embedded-page data-menu-cd="${menuCd}">
<div data-ui-page="fixture-list">
  <header data-ui-area="header"><h1>샘플 리스트 ${menuCd}</h1></header>
  <form data-ui-area="search" onsubmit="return false">
    <label class="xpf-search-field"><span>날짜</span>
      <input type="date" name="planDate" data-ui-field="plan-date" id="f-plan-date"></label>
    <label class="xpf-search-field"><span>부서</span>
      <select name="dept" data-ui-field="dept" id="f-dept">
        <option value="">-전체-</option><option value="D1">영업1팀</option><option value="D2">영업2팀</option>
      </select></label>
    <label class="xpf-search-field"><span>재직</span>
      <input type="checkbox" name="active" checked data-ui-field="active" id="f-active"></label>
    <div><span>회원명</span><input type="text" name="memberName" placeholder="회원명 입력"></div>
    <label class="xpf-search-field"><span>기간구분</span>
      <select name="dateType" data-ui-field="date-type" id="f-date-type"><option value="C">계약일</option><option value="E">계약종료일</option></select></label>
    <div role="group" aria-label="조회 기간">
      <input type="date" name="dtFrom" aria-label="조회 시작일" data-ui-field="dt-from" id="f-dt-from"><span aria-hidden="true">~</span>
      <input type="date" name="dtTo" aria-label="조회 종료일" data-ui-field="dt-to" id="f-dt-to"></div>
    <button type="button" data-ui-action="search" id="b-search">조회</button>
    <button type="button" data-ui-action="raise-error" id="b-error">오류발생</button>
    <button type="button" data-ui-action="save" id="b-save">저장</button>
    <button type="button" data-ui-action="excel-download" id="b-excel">엑셀</button>
    <button type="button" data-ui-action="close" data-close id="b-close">닫기</button>
    <button type="button" data-ui-action="flaky" id="b-flaky">재시도조회</button>
    <button type="button" data-ui-action="down" id="b-down">점검조회</button>
    <button type="button" data-ui-action="spin" id="b-spin">무한로딩</button>
    <button type="button" data-ui-action="stale-empty" id="b-stale">빈조회</button>
    <label class="xpf-search-field"><span>관리번호</span>
      <input type="text" name="mgmtNo" data-ui-field="mgmt-no" id="f-mgmt" oninput="this.value = ''"></label>
    <div class="xpf-search-field" data-member-id-search-component data-member-id-search-mode="select" data-ui-component="member-id-search">
      <span>회원ID</span>
      <input type="text" name="memberId" data-member-id-search-id data-ui-field="member-id" id="f-member-id">
      <input type="text" name="memberName" data-member-id-search-name data-ui-field="member-name" readonly aria-label="회원명 표시">
      <input type="hidden" name="memberIdSelection" data-member-selection>
    </div>
    <button type="button" data-ui-action="member-search" id="b-member-search">회원조회</button>
    <label class="xpf-search-field"><span>담당</span>
      <span data-code-lookup><input type="hidden" name="repCode" value="E1" data-code-lookup-code>
        <input type="text" value="홍길동" data-code-lookup-display data-ui-field="rep-display" id="f-rep">
        <button type="button" data-code-lookup-clear aria-label="담당 조건 초기화" onclick="this.parentElement.querySelectorAll('input').forEach((i) => { i.value = ''; })">×</button></span></label>
    <button type="button" data-ui-action="paged-search" id="b-paged">총계조회</button>
  </form>
  <div class="sales-detail-loading" data-ui-state="loading" hidden>loading</div>
  <div data-member-dialog role="dialog" aria-label="회원 검색" hidden>
    <table><tbody data-member-result-body></tbody></table>
    <button type="button" data-member-dialog-close>닫기</button>
  </div>
  <form hidden>
  </form>
  <section><div class="xpf-section-title"><h2>목록</h2><span data-ui-part="count"></span></div>
    <div class="xpf-table-wrap" data-ui-state="idle" id="vp">
      <table class="xpf-data-table" data-xpf-grid-key="fixture" aria-rowcount="1">
        <thead><tr><th>선택</th><th>No</th><th>회원명</th><th>금액</th></tr></thead>
        <tbody><tr data-empty-row><td colspan="4" class="xpf-empty">조회된 내역이 없습니다.</td></tr></tbody>
        <tfoot hidden><tr><td></td><td>합계</td><td></td><td></td></tr></tfoot>
      </table>
    </div></section>
</div>
<script>
  const form = document.querySelector('form');
  const vp = document.getElementById('vp');
  const table = vp.querySelector('table');
  document.getElementById('b-search').onclick = async () => {
    vp.dataset.uiState = 'loading';
    const body = JSON.stringify({ planDate: form.planDate.value, dept: form.dept.value, active: form.active.checked });
    const res = await fetch('/api/${menuCd}/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const data = await res.json();
    await fetch('/api/${menuCd}/totals', { method: 'POST', body: '{}' });
    const tbody = table.tBodies[0];
    tbody.innerHTML = data.rows.length ? data.rows.map((r, i) => '<tr><td><input type=checkbox></td><td>' + (i + 1)
      + '</td><td>' + r.name + '</td><td>' + r.amount + '</td></tr>').join('')
      : '<tr data-empty-row><td colspan="4" class="xpf-empty">조회된 내역이 없습니다.</td></tr>';
    const total = data.rows.reduce((s, r) => s + r.amount, 0);
    table.tFoot.hidden = !data.rows.length;
    table.tFoot.rows[0].cells[3].textContent = String(total);
    table.setAttribute('aria-rowcount', String(data.rows.length + 1 + (data.rows.length ? 1 : 0)));
    document.querySelector('[data-ui-part=count]').textContent = '총 ' + data.rows.length + '건 (' + (data.planDate || '-') + ') 재직:' + (data.active ? 'Y' : 'N');
    vp.dataset.uiState = data.rows.length ? 'ready' : 'empty';
  };
  document.getElementById('b-error').onclick = async () => {
    await fetch('/api/${menuCd}/fail');
    window.parent.salesPortalAlert('조회에 실패했습니다.');
  };
  document.getElementById('b-save').onclick = () => fetch('/api/${menuCd}/save', { method: 'POST', body: '{}' }).catch(() => {});
  document.getElementById('b-excel').onclick = () => { window.__excelClicked = true; };
  document.getElementById('b-close').onclick = () => { window.__closeClicked = true; };
  document.getElementById('b-flaky').onclick = () => fetch('/api/${menuCd}/flaky');
  document.getElementById('b-down').onclick = () => fetch('/api/${menuCd}/down');
  document.getElementById('b-spin').onclick = () => { vp.dataset.uiState = 'loading'; };
  document.getElementById('b-paged').onclick = async () => {
    // A paged grid: the page shows 3 rows, the server and the count text say 30.
    const data = await (await fetch('/api/${menuCd}/paged?offset=0&pageSize=3')).json();
    table.tBodies[0].innerHTML = data.items.map((r, i) => '<tr><td></td><td>' + (i + 1) + '</td><td>' + r + '</td><td>1</td></tr>').join('');
    table.tFoot.hidden = true;
    table.setAttribute('aria-rowcount', String(data.items.length + 1));
    document.querySelector('[data-ui-part=count]').textContent = '조회 결과 ' + data.totalCount + '건';
  };
  document.getElementById('b-stale').onclick = () => {
    // Empty result but a stale aria-rowcount (footer toggled after the rows were set).
    table.tBodies[0].innerHTML = '<tr data-empty-row><td colspan="4" class="xpf-empty">조회된 내역이 없습니다.</td></tr>';
    table.setAttribute('aria-rowcount', '3');
    document.querySelector('[data-ui-part=count]').textContent = '조회 결과 0건';
    vp.dataset.uiState = 'empty';
  };
  // Member lookup imitation: Enter selects an exact single match, otherwise opens the dialog.
  const idInput = document.getElementById('f-member-id');
  const dialog = document.querySelector('[data-member-dialog]');
  const choose = (m) => { idInput.value = m.id; form.memberName.value = m.name; form.memberIdSelection.value = m.id; dialog.hidden = true; };
  idInput.addEventListener('input', () => { form.memberIdSelection.value = ''; form.memberName.value = ''; });
  idInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const items = await (await fetch('/api/members?memberId=' + encodeURIComponent(idInput.value))).json();
    const exact = items.filter((m) => m.id === idInput.value);
    if (items.length === 1 && exact.length === 1) return choose(exact[0]);
    const body = dialog.querySelector('[data-member-result-body]');
    body.innerHTML = items.map((m, i) => '<tr data-member-index="' + i + '"><td>' + m.id + '</td><td>' + m.name + '</td></tr>').join('');
    body.querySelectorAll('tr').forEach((tr) => tr.addEventListener('dblclick', () => choose(items[Number(tr.dataset.memberIndex)])));
    dialog.querySelector('[data-member-dialog-close]').onclick = () => { dialog.hidden = true; };
    dialog.hidden = false;
  });
  document.getElementById('b-member-search').onclick = async () => {
    const selected = form.memberIdSelection.value === idInput.value ? idInput.value : '';
    await fetch('/api/${menuCd}/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId: selected }) });
    document.querySelector('[data-ui-part=count]').textContent = '회원:' + (selected || '-');
  };
</script></body></html>`;

function startServer({ requireLogin = false } = {}) {
  const seen = { saves: 0, searches: 0, totals: 0, flaky: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, type, body, headers = {}) => { res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, ...headers }); res.end(body); };
    if (url.pathname === '/login') return send(200, 'text/html', '<form><input name="accountId"></form>');
    if (requireLogin) return send(302, 'text/plain', '', { location: '/login' });
    if (url.pathname === '/dashboard' && url.searchParams.get('menuCd') === '9403') {
      seen.forbidden = (seen.forbidden || 0) + 1;
      return send(403, 'text/html', '<!doctype html><html><body><main data-ui-page="error-forbidden"><h1>접근 권한이 없습니다</h1></main></body></html>');
    }
    if (url.pathname === '/dashboard') {
      const cd = url.searchParams.get('menuCd');
      return send(200, 'text/html', cd ? SHELL(cd) : '<!doctype html><html><body><h1>dashboard</h1></body></html>');
    }
    const menu = url.pathname.match(/^\/menu\/(\w+)$/);
    if (menu) return send(200, 'text/html', MENU(menu[1]));
    if (url.pathname.endsWith('/search') && req.method === 'POST') {
      seen.searches += 1;
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const q = JSON.parse(raw || '{}');
        const rows = q.dept === 'D2' ? [] : [{ name: '가', amount: 10 }, { name: '나', amount: 20 }, { name: '다', amount: 30 }];
        // A little latency so the runner has to wait for the menu's own XHR.
        setTimeout(() => send(200, 'application/json', JSON.stringify({ rows, planDate: q.planDate, active: q.active })), 150);
      });
      return undefined;
    }
    if (url.pathname.endsWith('/fail')) return send(500, 'application/json', '{"message":"boom"}');
    if (url.pathname.endsWith('/totals')) { seen.totals += 1; return send(200, 'application/json', '{}'); }
    if (url.pathname.endsWith('/flaky')) { seen.flaky += 1; return send(seen.flaky % 2 ? 503 : 200, 'application/json', '{}'); }
    if (url.pathname.endsWith('/down')) return send(503, 'text/plain', 'unavailable');
    if (url.pathname.endsWith('/paged')) return send(200, 'application/json', JSON.stringify({ totalCount: 30, items: ['a', 'b', 'c'] }));
    if (url.pathname === '/api/members') {
      const all = [{ id: 'm-one', name: '하나' }, { id: 'm-two', name: '둘' }, { id: 'm-two2', name: '둘둘' }];
      const q = url.searchParams.get('memberId') || '';
      return send(200, 'application/json', JSON.stringify(all.filter((m) => m.id.startsWith(q))));
    }
    if (url.pathname.endsWith('/save')) { seen.saves += 1; return send(200, 'application/json', '{}'); }
    return send(404, 'text/plain', 'not found');
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, seen, baseUrl: `http://127.0.0.1:${server.address().port}` })));
}

const tc = (menuCd, cases) => ({ menuCd, menuName: '샘플', portal: { route: `/menu/${menuCd}` }, model: { buttons: [{ label: '저장', kind: 'write' }] }, cases });
const searchCase = {
  id: '9001-S01', title: '조회', kind: 'search', write: false, targets: ['portal', 'magma'],
  steps: [
    { do: 'open' },
    { do: 'fill', label: '날짜', value: '2026.08.04' },
    { do: 'select', label: '부서', value: '영업1팀' },
    { do: 'check', label: '재직', value: false },
    { do: 'fill', label: '회원명', value: '홍길동' },
    { do: 'click', label: '조회' },
    { do: 'waitIdle' },
  ],
  expect: [
    { type: 'noError' },
    { type: 'visible', text: '샘플 리스트 9001' },
    { type: 'visible', text: '2026-08-04' },
    { type: 'visible', text: '재직:N' },
    { type: 'columns', includes: ['회원명', '금액'] },
    { type: 'columns', exact: ['선택', 'No', '회원명', '금액'] },
    { type: 'rows', op: '==', value: 3 },
    { type: 'parity', fields: ['rows'] },
  ],
};

describe('portal runner (fixture)', () => {
  let fx;
  let home;
  let runDir;
  let runner;
  const config = () => ({ portal: { baseUrl: fx.baseUrl, entryPath: '/dashboard?menuCd={menuCd}' }, write: { mode: 'read', allowMenus: [] } });

  before(async () => {
    fx = await startServer();
    home = mkdtempSync(join(tmpdir(), 'bpqa-portal-'));
    runDir = join(home, 'runs', 'test-run');
    runner = await createPortalRunner(config(), runDir, { home });
    const login = await runner.login();
    assert.equal(login.ok, true);
  });
  after(async () => {
    await runner?.close();
    fx?.server.close();
    rmSync(home, { recursive: true, force: true });
  });

  test('open, fill, select, check, click 조회 -> columns, rows, totals', async () => {
    const r = await runner.runCase(tc('9001', [searchCase]), searchCase);
    assert.equal(r.verdict, 'pass', JSON.stringify(r, null, 2));
    assert.deepEqual(Object.keys(r), ['runId', 'menuCd', 'caseId', 'target', 'verdict', 'reason', 'checks', 'observed', 'shots', 'ms', 'startedAt', 'judgedBy']);
    assert.equal(r.runId, 'test-run');
    assert.equal(r.target, 'portal');
    assert.equal(r.observed.rows, 3);
    assert.deepEqual(r.observed.columns, ['선택', 'No', '회원명', '금액']);
    assert.deepEqual(r.observed.totals?.[0], ['', '합계', '', '60']);
    assert.ok(r.observed.texts.some((t) => t.includes('총 3건')));
    assert.equal(r.checks.length, 7); // parity is left to judge.mjs
    assert.equal(r.shots.length, 1);
    assert.ok(existsSync(join(runDir, r.shots[0])));
    assert.ok(fx.seen.searches >= 1, 'query POST allowed');
    assert.ok(fx.seen.totals >= 1, '/totals POST allowed');
    assert.equal(r.observed.request.method, 'POST');
    assert.equal(r.observed.request.path, '/api/9001/search');
    assert.deepEqual(r.observed.request.body, { planDate: '2026-08-04', dept: 'D1', active: false });
    const recipe = JSON.parse(readFileSync(join(home, 'recipes', 'portal', '9001.json'), 'utf8'));
    assert.equal(recipe.labels['field:날짜'].selector, '#f-plan-date');
    assert.equal(recipe.labels['action:조회'].selector, '#b-search');
    assert.equal(recipe.labels['field:회원명'].strategy, 'label/aria/placeholder');
  });

  test('second case reuses the page and cached selectors; rows op fails mechanically', async () => {
    const kase = {
      id: '9001-S02', kind: 'filter', write: false,
      steps: [{ do: 'open' }, { do: 'select', label: '부 서:', value: '영업2팀' }, { do: 'click', label: '조회' }],
      expect: [{ type: 'noError' }, { type: 'rows', op: '>=', value: 1 }],
    };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'fail');
    assert.equal(r.observed.rows, 0);
    assert.match(r.reason, /rows 0/);
  });

  test('error toast + 5xx -> fail with errors observed', async () => {
    const kase = { id: '9001-E01', steps: [{ do: 'open' }, { do: 'click', label: '오류발생' }], expect: [{ type: 'noError' }] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'fail');
    assert.match(r.reason, /^alert: 조회에 실패했습니다\.; noError failed/);
    assert.deepEqual(r.observed.alerts, ['조회에 실패했습니다.']);
    assert.ok(r.observed.errors.some((e) => e.includes('조회에 실패했습니다.')), r.observed.errors.join('\n'));
    assert.ok(r.observed.errors.some((e) => /http 500 GET \/api\/9001\/fail/.test(e)), r.observed.errors.join('\n'));
  });

  test('write case is blocked by scope without touching the browser', async () => {
    const kase = { id: '9001-W01', kind: 'write', write: true, steps: [{ do: 'open' }, { do: 'click', label: '저장' }], expect: [] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'blocked');
    assert.equal(r.reason, 'write scope');
    assert.equal(fx.seen.saves, 0);
    assert.equal(writeAllowed({ write: { mode: 'write', allowMenus: ['9001'] } }, { menuCd: '9001' }, { write: true }), true);
    assert.equal(writeAllowed({ write: { mode: 'write', allowMenus: [] } }, { menuCd: '9001' }, { write: true }), false);
  });

  test('a read case that fires a mutating POST is aborted and blocked', async () => {
    const t = { ...tc('9001', []), model: {} }; // 저장 not declared as write: the network gate must catch it
    const kase = { id: '9001-W02', steps: [{ do: 'open' }, { do: 'click', label: '저장' }], expect: [{ type: 'noError' }] };
    const r = await runner.runCase(t, kase);
    assert.equal(r.verdict, 'blocked');
    assert.match(r.reason, /^write scope: POST \/api\/9001\/save/);
    assert.equal(fx.seen.saves, 0);
  });

  test('download/excel and main-page 닫기 are verified, never clicked', async () => {
    const kase = { id: '9001-X01', steps: [{ do: 'open' }, { do: 'click', label: '엑셀' }, { do: 'click', label: '닫기' }], expect: [{ type: 'noError' }] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'pass', JSON.stringify(r));
    assert.deepEqual(r.observed.notClicked, ['엑셀 (download/unsafe)', '닫기 (closes menu tab)']);
    const frame = runner.page.frames().find((f) => f.url().includes('/menu/9001'));
    assert.equal(await frame.evaluate(() => window.__excelClicked ?? false), false);
    assert.equal(await frame.evaluate(() => window.__closeClicked ?? false), false);
  });

  test('hidden loading marker does not block idle; a stuck visible one is capped and recorded', async () => {
    const quick = { id: '9001-I01', steps: [{ do: 'open' }, { do: 'waitIdle' }], expect: [{ type: 'noError' }] };
    const r1 = await runner.runCase(tc('9001', [quick]), quick);
    assert.equal(r1.verdict, 'pass');
    assert.equal(r1.observed.idleTimeout, undefined);
    assert.ok(r1.ms < 2000, `ms ${r1.ms}`);
    const stuck = { id: '9001-I02', steps: [{ do: 'open' }, { do: 'click', label: '무한로딩' }, { do: 'waitIdle' }], expect: [{ type: 'noError' }] };
    const r2 = await runner.runCase(tc('9001', [stuck]), stuck);
    assert.equal(r2.verdict, 'pass', JSON.stringify(r2));
    assert.equal(r2.observed.idleTimeout, true);
    assert.ok(r2.ms < 11000, `ms ${r2.ms}`); // two capped waits (click settle + waitIdle) of 4 s each
  });

  test('503 is retried once; a persistent 503 blocks the case as an environment problem', async () => {
    const flaky = { id: '9001-R01', steps: [{ do: 'open' }, { do: 'click', label: '재시도조회' }], expect: [{ type: 'noError' }] };
    const r1 = await runner.runCase(tc('9001', [flaky]), flaky);
    assert.equal(r1.verdict, 'pass', JSON.stringify(r1));
    assert.equal(fx.seen.flaky, 2);
    const down = { id: '9001-R02', steps: [{ do: 'open' }, { do: 'click', label: '점검조회' }], expect: [{ type: 'noError' }] };
    const r2 = await runner.runCase(tc('9001', [down]), down);
    assert.equal(r2.verdict, 'blocked');
    assert.equal(r2.reason, 'server 503 /api/9001/down');
  });

  test('date range addressed to a "date type select + from/to" composite fills the dates', async () => {
    const kase = {
      id: '9001-D01',
      steps: [{ do: 'open' }, { do: 'fill', label: '기간구분', value: '2026-07-10 ~ 2026-07-11', option: '계약종료일' }],
      expect: [{ type: 'noError' }],
    };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'pass', JSON.stringify(r));
    const frame = runner.page.frames().find((f) => f.url().includes('/menu/9001'));
    assert.deepEqual(await frame.evaluate(() => [form.dateType.value, form.dtFrom.value, form.dtTo.value]), ['E', '2026-07-10', '2026-07-11']);
  });

  test('unknown label -> unsure, reported with suggestions', async () => {
    const kase = { id: '9001-U01', steps: [{ do: 'open' }, { do: 'fill', label: '존재하지않는필드', value: 'x' }], expect: [{ type: 'noError' }] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'unsure');
    assert.match(r.reason, /unresolved label/);
    const miss = runner.unresolved.find((u) => u.caseId === '9001-U01');
    assert.ok(miss.suggestions.includes('날짜'));
  });

  test('menus opened in sequence on one runner stay isolated (tab limit in the shell)', async () => {
    const seen = [];
    for (const cd of ['9201', '9202', '9203']) {
      const kase = { id: `${cd}-S01`, steps: [{ do: 'open' }, { do: 'waitIdle' }], expect: [{ type: 'noError' }, { type: 'visible', text: `샘플 리스트 ${cd}` }, { type: 'columns', includes: ['회원명'] }] };
      const r = await runner.runCase(tc(cd, [kase]), kase);
      assert.equal(r.verdict, 'pass', JSON.stringify(r));
      seen.push(r.observed.texts[0]);
    }
    assert.deepEqual(seen, ['샘플 리스트 9201', '샘플 리스트 9202', '샘플 리스트 9203']);
  });

  test('forbidden menu -> blocked "no permission (403)" for every case, decided once', async () => {
    const cases = ['S01', 'S02', 'S03'].map((n) => ({ id: `9403-${n}`, steps: [{ do: 'open' }, { do: 'waitIdle' }], expect: [{ type: 'noError' }] }));
    const before = fx.seen.forbidden || 0;
    const out = [];
    for (const kase of cases) out.push(await runner.runCase(tc('9403', cases), kase));
    assert.deepEqual(out.map((r) => [r.verdict, r.reason]), cases.map(() => ['blocked', 'no permission (403)']));
    assert.equal((fx.seen.forbidden || 0) - before, 1, 'the forbidden menu is opened only once');
    assert.ok(out[2].ms < 50);
  });

  test('empty result with a stale aria-rowcount counts 0 rows', async () => {
    const kase = { id: '9001-E02', steps: [{ do: 'open' }, { do: 'click', label: '빈조회' }], expect: [{ type: 'rows', op: '==', value: 0 }] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'pass', JSON.stringify(r));
    assert.equal(r.observed.rows, 0);
  });

  test('row counts: response total > count text > aria > DOM, with the sources exposed', async () => {
    const kase = { id: '9001-P01', steps: [{ do: 'open' }, { do: 'click', label: '총계조회' }], expect: [{ type: 'rows', op: '==', value: 30 }] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'pass', JSON.stringify(r));
    assert.deepEqual(r.observed.rowCounts, { aria: 3, dom: 3, text: 30, response: 30 });
    assert.equal(r.observed.rowCountConflict, true);
    assert.equal(r.observed.request.total, 30);
  });

  test('fill "" clears a preset select and a code lookup', async () => {
    const kase = {
      id: '9001-C01',
      steps: [{ do: 'open' }, { do: 'select', label: '부서', value: '영업1팀' }, { do: 'fill', label: '부서', value: '' }, { do: 'fill', label: '담당', value: '' }, { do: 'click', label: '조회' }],
      expect: [{ type: 'noError' }],
    };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'pass', JSON.stringify(r));
    assert.equal(r.observed.request.body.dept, '');
    const frame = runner.page.frames().find((f) => f.url().includes('/menu/9001'));
    assert.deepEqual(await frame.evaluate(() => [form.repCode.value, document.getElementById('f-rep').value]), ['', '']);
  });

  test('a fill the page does not keep fails the step', async () => {
    const kase = { id: '9001-F01', steps: [{ do: 'open' }, { do: 'fill', label: '관리번호', value: '17503399' }], expect: [{ type: 'noError' }] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'fail');
    assert.match(r.reason, /fill not applied: 관리번호/);
  });

  test('member lookup: select the exact member (directly or via the dialog), else fail', async () => {
    for (const id of ['m-one', 'm-two']) {
      const kase = { id: `9001-L-${id}`, steps: [{ do: 'open' }, { do: 'fill', label: '회원ID', value: id }, { do: 'click', label: '회원조회' }], expect: [{ type: 'visible', text: `회원:${id}` }] };
      const r = await runner.runCase(tc('9001', [kase]), kase);
      assert.equal(r.verdict, 'pass', JSON.stringify(r));
      assert.deepEqual(r.observed.request, { method: 'POST', path: '/api/9001/search', query: {}, body: { memberId: id } });
    }
    const kase = { id: '9001-L-none', steps: [{ do: 'open' }, { do: 'fill', label: '회원ID', value: 'nobody' }], expect: [] };
    const r = await runner.runCase(tc('9001', [kase]), kase);
    assert.equal(r.verdict, 'fail');
    assert.match(r.reason, /lookup not selected: 회원ID nobody/);
  });

  test('non-portal case is skipped', async () => {
    const kase = { id: '9001-M01', targets: ['magma'], steps: [], expect: [] };
    assert.equal((await runner.runCase(tc('9001', [kase]), kase)).verdict, 'skipped');
  });

  test('pool runs menus in parallel contexts sharing one browser', async () => {
    const jobs = ['9101', '9102', '9103'].map((cd) => {
      const kase = { ...searchCase, id: `${cd}-S01`, expect: [{ type: 'noError' }, { type: 'rows', op: '==', value: 3 }, { type: 'visible', text: `샘플 리스트 ${cd}` }] };
      return { tc: tc(cd, [kase]), kase };
    });
    const seen = [];
    const out = await runPortalPool(config(), runDir, jobs, { home, workers: 2, onResult: (r) => seen.push(r.caseId) });
    assert.equal(out.login.ok, true);
    assert.equal(out.results.length, 3);
    assert.deepEqual(out.results.map((r) => r.verdict), ['pass', 'pass', 'pass'], JSON.stringify(out.results.map((r) => r.reason)));
    assert.equal(seen.length, 3);
  });
});

describe('portal runner login gate', () => {
  test('dashboard redirecting to /login -> blocked LOGIN_NEEDED', async () => {
    const fx = await startServer({ requireLogin: true });
    const home = mkdtempSync(join(tmpdir(), 'bpqa-portal-'));
    const runner = await createPortalRunner({ portal: { baseUrl: fx.baseUrl }, write: { mode: 'read' } }, join(home, 'runs', 'r1'), { home });
    try {
      const login = await runner.login();
      assert.equal(login.reason, 'LOGIN_NEEDED');
      const kase = { id: '9001-S01', steps: [{ do: 'open' }], expect: [] };
      const r = await runner.runCase(tc('9001', [kase]), kase);
      assert.equal(r.verdict, 'blocked');
      assert.equal(r.reason, 'login: LOGIN_NEEDED');
    } finally {
      await runner.close();
      fx.server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('helpers', () => {
  test('date and label normalisation', () => {
    assert.equal(normalizeDateValue('2026.8.4'), '2026-08-04');
    assert.equal(normalizeDateValue('20260804'), '2026-08-04');
    assert.equal(normalizeDateValue('2026-08', 'month'), '2026-08');
    assert.match(normalizeDateValue('오늘'), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(normalizeLabel(' 부 서: '), '부서');
    assert.equal(exactLabel('날짜 *'), '날짜');
    assert.equal(looksLikeDate('17503399'), false); // a sales number
    assert.equal(looksLikeDate('20260710'), true);
    assert.equal(looksLikeDate('2026-07-10 ~ 2026-07-11'), true);
  });
});
