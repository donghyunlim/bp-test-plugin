import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_TEMPLATE, ConfigError, initWorkspace, loadConfig, resolveHome } from '../cli/lib/config.mjs';
import { classifyButton, cleanSample, extractRoute, listPrds, loadMenu, parseMenuCatalog, parsePrd, parseRouteSource } from '../cli/lib/prd.mjs';
import { buildTc } from '../cli/lib/tcgen.mjs';

const prdRoot = fileURLToPath(new URL('./fixtures/prd', import.meta.url));
const cli = fileURLToPath(new URL('../cli/bpqa.mjs', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'bpqa-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const menus = Object.fromEntries(listPrds(prdRoot).map((prd) => [loadMenu(prd, { prdRoot }).menuCd, loadMenu(prd, { prdRoot })]));
const find = (tc, title) => tc.cases.find((c) => c.title === title);

test('lists PRDs and ignores .md.md leftovers', () => {
  assert.deepEqual(Object.keys(menus), ['9000', '9001', '9002']);
});

test('parses a Notion HTML PRD', () => {
  const menu = menus['9001'];
  assert.equal(menu.menuName, '샘플 조회');
  assert.deepEqual(menu.path, ['샘플', '샘플 조회']);
  assert.equal(menu.xfdl, 'SMP::SMP_SampleList.xfdl');
  assert.equal(menu.route, '/samples/orders');
  assert.equal(menu.navigation, false);
  assert.deepEqual(
    menu.model.filters.map((f) => [f.label, f.input, f.required, f.sample]),
    [
      ['등록일', 'date', true, '2030-01-02 ~ 2030-01-03'],
      ['상점', 'select', true, '가상상점'],
      ['상품군', 'select', false, ''],
      ['회원ID', 'lookup', false, 'sample01 / 가상회사'],
      ['재직', 'check', false, '체크 해제'],
    ],
  );
  assert.deepEqual(menu.model.columns, ['선택', '주문번호', '회원아이디', '회원명', '금액(원)']);
  assert.deepEqual(menu.model.buttons.map((b) => b.kind), ['search', 'download', 'open', 'write', 'write', 'open']);
  assert.deepEqual(menu.model.subScreens, [{ menuCd: '9011', name: '샘플 상세' }]);
  assert.equal(menu.model.popups.length, 3);
});

test('parses plain markdown tables and bullets', () => {
  const { model } = menus['9002'];
  assert.deepEqual(model.filters.map((f) => [f.label, f.required, f.sample]), [['코드', true, '']]);
  assert.deepEqual(model.columns, ['변경일시', '변경자']);
  assert.deepEqual(model.buttons.map((b) => b.kind), ['search', 'other']);
});

test('reads "area | description" tables and decomposed Hangul', () => {
  const text = '# 9003 샘플\n## 기능\n### 리스트 항목\n|영역|설명|\n|---|---|\n|번호|번호를 노출합니다.|\n|신청자|이름, 부서를 노출합니다.|\n';
  assert.deepEqual(parsePrd(text.normalize('NFD')).model.columns, ['번호', '신청자']);
  const listed = '### 리스트 항목\n|영역|표시 항목|\n|---|---|\n|주문|번호, 이름, 금액(원, 부가세)을 표시합니다.|\n';
  assert.deepEqual(parsePrd(listed).model.grids, [{ name: '주문', columns: ['번호', '이름', '금액(원, 부가세)'] }]);
});

test('classifies buttons; unsure data changes become write', () => {
  const kind = (label, note) => classifyButton(label, note).kind;
  assert.equal(kind('검색'), 'search');
  assert.equal(kind('엑셀'), 'download');
  assert.equal(kind('닫기'), 'other');
  assert.equal(kind('변경이력'), 'open');
  for (const label of ['저장', '행삭제', '승인', '문자발송', '엑셀업로드', 'EXCEL 삭제', '상계', '신규']) assert.equal(kind(label), 'write', label);
  assert.equal(kind('완료', '선택한 건을 확정합니다.'), 'write');
  assert.equal(classifyButton('승인').writeKind, 'approve');
  assert.equal(classifyButton('문자발송').writeKind, 'send');
  assert.equal(classifyButton('환불').writeKind, 'payment');
});

test('drops samples that are not values', () => {
  for (const raw of ['미입력', '-선택-', '입력하지 않음', 'DB 검증 필요', '조건을 입력합니다.', '']) assert.equal(cleanSample(raw), '', raw);
  assert.equal(cleanSample('`A` 또는 `B`'), 'A');
});

test('route source, catalog and route extraction', () => {
  const java = 'String A_CD = "9001";\nString B_CD = "9002";\nroute(routes, "/a", A_CD);\nroute(\n  routes,\n  "/b?mode=1",\n  B_CD\n);';
  assert.deepEqual([...parseRouteSource(java)], [['9001', '/a'], ['9002', '/b?mode=1']]);
  const catalog = parseMenuCatalog('menuCd\tparentMenuCd\tname\txplatformPath\n9001\t9000\t샘플 조회\tA::B.xfdl\n');
  assert.deepEqual(catalog.get('9001'), { name: '샘플 조회', parent: '9000', xfdl: 'A::B.xfdl' });
  assert.equal(extractRoute('| Sales Portal route | `/x/list?embedded=1` |', '9001'), '/x/list');
  assert.equal(extractRoute('화면 route `/x/search`', '9001'), null);
  assert.equal(extractRoute('`/dashboard?menuCd=9001` entryPath `/dashboard?menuCd=9001`', '9001'), null);
});

test('smoke tier', () => {
  const tc = buildTc(menus['9001']);
  assert.equal(tc.tier, 'smoke');
  assert.deepEqual(tc.cases.map((c) => c.id), ['9001-S01', '9001-S02']);
  const [enter, search] = tc.cases;
  assert.deepEqual(enter.expect, [{ type: 'noError' }, { type: 'visible', text: '샘플 조회' }]);
  assert.deepEqual(search.steps, [
    { do: 'open' },
    { do: 'waitIdle' },
    { do: 'fill', label: '등록일', value: '2030-01-02 ~ 2030-01-03' },
    { do: 'select', label: '상점', value: '가상상점' },
    // The first identifying filter with a sample is applied even when optional.
    { do: 'fill', label: '회원ID', value: 'sample01' },
    { do: 'click', label: '조회' },
    { do: 'waitIdle' },
  ]);
  assert.deepEqual(search.expect, [
    { type: 'noError' },
    { type: 'columns', includes: ['주문번호', '회원아이디', '회원명', '금액(원)'] },
    { type: 'rows', op: '>=', value: 1 },
    { type: 'parity', fields: ['rows', 'columns'] },
  ]);
});

test('no sample value and no xfdl: rows >= 0, portal only, no parity', () => {
  const search = buildTc(menus['9002']).cases[1];
  assert.deepEqual(search.targets, ['portal']);
  assert.equal(search.expect.find((e) => e.type === 'rows').value, 0);
  assert.equal(search.expect.some((e) => e.type === 'parity'), false);
});

test('navigation group gets only S01, even in the deep tier', () => {
  assert.equal(menus['9000'].navigation, true);
  assert.deepEqual(buildTc(menus['9000'], { deep: true }).cases.map((c) => c.id), ['9000-S01']);
});

test('deep tier guards writes and never clicks downloads', () => {
  const tc = buildTc(menus['9001'], { deep: true });
  assert.equal(new Set(tc.cases.map((c) => c.id)).size, tc.cases.length);
  assert.deepEqual(find(tc, '필터: 회원ID').steps.at(-3), { do: 'fill', label: '회원ID', value: 'sample01' });
  assert.deepEqual(find(tc, '필터: 재직').steps.at(-3), { do: 'check', label: '재직', value: false });
  assert.equal(find(tc, '버튼 표시: 엑셀').steps.some((s) => s.do === 'click'), false);
  assert.equal(find(tc, '팝업: 회원검색').write, false);
  assert.deepEqual(find(tc, '팝업: 주문 상세').steps.at(-3), { do: 'openPopup', label: '주문번호', in: 'grid' });
  assert.equal(find(tc, '팝업: 저장 확인').write, true);
  assert.equal(find(tc, '그리드 컬럼 구성과 순서').expect[1].ordered, true);
  const writeLabels = new Set(tc.model.buttons.filter((b) => b.kind === 'write').map((b) => b.label));
  for (const c of tc.cases) {
    const presses = c.steps.some((s) => ['click', 'openPopup'].includes(s.do) && writeLabels.has(s.label));
    assert.equal(c.write, presses, c.id);
  }
  assert.equal(tc.gaps.length, 2); // 상품군 has no sample, 행 더블클릭 has no caption
});

test('workspace: template has placeholders only, env wins, upward search', () => {
  const home = join(tmp, 'a', 'bp-qa');
  assert.equal(initWorkspace(home).created, true);
  assert.equal(initWorkspace(home).created, false);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), CONFIG_TEMPLATE);
  assert.equal(resolveHome({ cwd: join(tmp, 'a'), env: {} }), home);
  assert.equal(resolveHome({ home: '/x', env: { BPQA_HOME: '/y' } }), '/y');
  assert.throws(() => resolveHome({ cwd: '/', env: {} }), ConfigError);
  assert.equal(loadConfig({ home, env: {} }).paths.tcFile('9001'), join(home, 'tc', '9001.json'));
  writeFileSync(join(tmp, 'config.json'), '{"write":{"mode":"all"}}');
  assert.throws(() => loadConfig({ home: tmp, env: {} }), /portal\.baseUrl[\s\S]*write\.mode/);
});

test('CLI: tc build and menus --grep', () => {
  const home = join(tmp, 'cli');
  initWorkspace(home);
  const config = { ...CONFIG_TEMPLATE, prdRoot, menuCatalog: '', deepMenus: ['9001'] };
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  const env = { ...process.env, BPQA_HOME: home };
  const out = execFileSync(process.execPath, [cli, 'tc', 'build'], { env, encoding: 'utf8' });
  assert.match(out, /menus: 3 \(navigation only: 1, deep: 1\)/);
  assert.deepEqual(readdirSync(join(home, 'tc')).sort(), ['9000.json', '9001.json', '9002.json']);
  const list = execFileSync(process.execPath, [cli, 'menus', '--grep', '이력'], { env, encoding: 'utf8' });
  assert.match(list, /^9002\t샘플 이력\tsmoke 2\tdeep 0/);
  assert.equal(spawnSync(process.execPath, [cli, 'tc', 'build', '--menu', '1'], { env }).status, 1);
});
