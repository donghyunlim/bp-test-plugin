// Parsed menu -> TC file. Pure functions; no I/O and no model call.
import { checkValue, classifyButton } from './prd.mjs';

const ALL = /^[-\s]*전체[-\s]*$/;
/** Identifying filters in the order they are tried for the default search. */
const KEY_FILTERS = [/^회원 ?(아이디|ID)$/i, /^매출 ?번호$/, /^사업자 ?(등록)?번호$/, /^계약 ?번호$/, /^견적 ?번호$/, /^회원$/];
const ISO_DATE = /^\d{4}[-./]\d{1,2}/;

/** Step that applies a documented sample to one filter, or null when there is nothing concrete. */
export function filterStep(filter, { allowAll = true } = {}) {
  const { label, input, sample } = filter;
  if (input === 'check') {
    const value = checkValue(sample);
    return value === null ? null : { do: 'check', label, value };
  }
  if (!sample || (!allowAll && ALL.test(sample))) return null;
  if (input === 'select') return { do: 'select', label, value: sample };
  if (input === 'date') {
    // "오늘" and similar relative words are screen defaults, not typable values.
    return ISO_DATE.test(sample) || /^\d{1,4}$/.test(sample) ? { do: 'fill', label, value: sample } : null;
  }
  // "id / name" and "name (dept/no)" document one person or member; type only the first part.
  return { do: 'fill', label, value: sample.split(/\s\/\s|\s\(/)[0].trim() };
}

/** Steps that make the default search valid. `concrete`: the PRD promised data for these values. */
function searchSetup(filters) {
  const steps = [];
  let concrete = false;
  let complete = true;
  const apply = (filter) => {
    const step = filterStep(filter);
    if (!step) return false;
    steps.push(step);
    if (filter.input !== 'check' && !ALL.test(filter.sample) && !filter.sampleNote) concrete = true;
    return true;
  };
  for (const filter of filters.filter((f) => f.required)) {
    if (!apply(filter) && !filter.default) complete = false;
    if (filter.sampleNote) complete = false;
  }
  // "one of these is required": the first one with a sample satisfies the rule.
  const anyOf = filters.some((f) => /중 ?(하나|1개|한 ?개)|1개 이상/.test(f.requiredNote ?? '') && !ALL.test(f.sample) && apply(f));
  // Many list screens refuse a search without one identifying condition ("회원, 매출번호 중 하나 이상") even
  // when the PRD marks none as required. The documented sample of the first key filter satisfies that rule.
  if (!anyOf) {
    const used = new Set(steps.map((s) => s.label));
    const usable = (f) => !used.has(f.label) && f.sample && !ALL.test(f.sample) && f.input !== 'check';
    const pick = (inputs) => KEY_FILTERS.map((re) => filters.find((f) => re.test(f.label) && usable(f) && inputs(f.input))).find(Boolean);
    // A typed value always counts; a lookup field may need its search popup before the screen accepts it.
    const key = pick((input) => input === 'text') ?? pick(() => true);
    if (key) apply(key);
  }
  // Keep PRD order: a later filter often depends on an earlier one.
  const order = (st) => filters.findIndex((f) => f.label === st.label);
  steps.sort((a, b) => order(a) - order(b));
  return { steps, rowsExpected: concrete && complete };
}

/** Columns a header row should show. The row selector has no caption. */
const headerColumns = (columns) => columns.filter((c) => !/^(선택|라디오 ?버튼|체크 ?박스|집계 행)$/.test(c));

const josaFree = (text) => text.replace(/\s+/g, '');

/** Finds what to press for a popup: a known button, a grid column, or the words in the PRD. */
export function popupTrigger(popup, model) {
  const text = josaFree(popup.trigger);
  const name = josaFree(popup.name);
  const longest = (items) => items.sort((a, b) => b.length - a.length)[0];
  const buttons = model.buttons.filter((b) => !b.gesture && !['search', 'other', 'download'].includes(b.kind));
  const exact = buttons.find((b) => josaFree(b.label) === name);
  if (exact) return { label: exact.label, button: exact };
  const label = longest(buttons.map((b) => b.label).filter((l) => text.includes(josaFree(l))));
  if (label) return { label, button: buttons.find((b) => b.label === label) };
  // Opened from the search area: the control is the filter, not the grid column of the same name.
  if (/조건|필터|필드|Enter|입력란/i.test(popup.trigger)) {
    const filter = longest(model.filters.map((f) => f.label).filter((l) => text.includes(josaFree(l))));
    if (filter) return { label: filter, in: 'filter' };
  }
  const columns = model.columns.filter((c) => c.length >= 2 && text.includes(josaFree(c)));
  const pressed = columns.filter((c) => {
    const rest = text.slice(text.indexOf(josaFree(c)) + josaFree(c).length);
    return /^[을를의]?[^,.]{0,4}(클릭|선택|누르|더블|두번|링크)/.test(rest);
  });
  const column = longest(pressed) ?? longest(columns);
  if (column) {
    // A cell such as "수정" or "취소" acts like a write button inside the row.
    const acts = /(변경|수정|취소|삭제|등록|승인|반려|요청|처리|발행|환불)$/.test(column);
    return { label: column, in: 'grid', ...(acts && { button: { label: column, ...classifyButton(column) } }) };
  }
  // A caption that the button table does not list still needs the write check.
  const words = /([^\s.,]+)\s*버튼/.exec(popup.trigger)?.[1];
  return words ? { label: words, button: { label: words, ...classifyButton(words) } } : null;
}

/**
 * menu: result of prd.mjs loadMenu(). Options: deep (add the deep tier), key (unique file key when
 * two PRDs share one menuCd; defaults to menuCd).
 */
export function buildTc(menu, { deep = false, key = menu.menuCd } = {}) {
  const { model } = menu;
  const targets = menu.xfdl ? ['portal', 'magma'] : ['portal'];
  const search = model.buttons.find((b) => b.kind === 'search');
  const setup = searchSetup(model.filters);
  // Grids inside popups or detail forms are not on the first screen.
  const onScreen = model.grids.filter((g) => !/팝업|상세 ?항목/.test(g.name));
  const mainColumns = headerColumns(onScreen[0]?.columns ?? []);
  const cases = [];
  const gaps = [];
  const count = { S: 0, D: 0 };
  const add = (series, title, kind, steps, expect, extra = {}) => {
    count[series] += 1;
    cases.push({
      id: `${key}-${series}${String(count[series]).padStart(2, '0')}`,
      title,
      kind,
      tier: series === 'S' ? 'smoke' : 'deep',
      write: false,
      ...extra,
      targets,
      steps,
      expect,
    });
  };
  const open = { do: 'open' };
  const idle = { do: 'waitIdle' };
  const noError = { type: 'noError' };
  const searchSteps = search ? [...setup.steps, { do: 'click', label: search.label }, idle] : [];

  add('S', '메뉴 진입', 'enter', [open, idle], [noError, { type: 'visible', text: menu.menuName }]);
  if (search && !menu.navigation) {
    const expect = [noError];
    if (mainColumns.length) expect.push({ type: 'columns', includes: mainColumns });
    expect.push({ type: 'rows', op: '>=', value: setup.rowsExpected ? 1 : 0 });
    if (menu.xfdl) expect.push({ type: 'parity', fields: mainColumns.length ? ['rows', 'columns'] : ['rows'] });
    add('S', '기본 조회', 'search', [open, idle, ...searchSteps], expect);
  }

  if (deep && !menu.navigation) {
    for (const filter of model.filters) {
      const step = filterStep(filter);
      if (!step) {
        gaps.push(`filter "${filter.label}": no usable sample value`);
        continue;
      }
      // Keep PRD order: a later filter often depends on an earlier one (site -> member type).
      const order = (s) => model.filters.findIndex((f) => f.label === s.label);
      const applied = [...setup.steps.filter((s) => s.label !== filter.label), step].sort((a, b) => order(a) - order(b));
      const run = search ? [{ do: 'click', label: search.label }, idle] : [idle];
      add('D', `필터: ${filter.label}`, 'filter', [open, idle, ...applied, ...run], [noError]);
    }

    for (const button of model.buttons.filter((b) => !['search', 'write'].includes(b.kind))) {
      if (button.gesture) {
        gaps.push(`button "${button.label}": grid or pager gesture without a caption`);
        continue;
      }
      if (button.kind === 'download') {
        add('D', `버튼 표시: ${button.label}`, 'button', [open, idle], [noError, { type: 'visible', text: button.label }]);
        continue;
      }
      // The popup case of the same button also checks the title and closes the popup.
      add('D', `버튼: ${button.label}`, 'button', [open, idle, { do: 'click', label: button.label }, idle], [noError]);
    }

    for (const popup of model.popups) {
      const trigger = popupTrigger(popup, model);
      if (!trigger) {
        gaps.push(`popup "${popup.name}": trigger control not found in the PRD`);
        continue;
      }
      // Pressing a write button stays behind the write guard even when it should only open a popup.
      const write = trigger.button?.kind === 'write';
      const before = trigger.in === 'grid' ? searchSteps : [];
      add(
        'D',
        `팝업: ${popup.name}`,
        'popup',
        [
          open,
          idle,
          ...before,
          { do: 'openPopup', label: trigger.label, ...(trigger.in && { in: trigger.in }), ...(write && { guard: 'write' }) },
          idle,
          { do: 'closePopup' },
        ],
        [noError, { type: 'visible', text: popup.name }],
        write ? { write: true, writeKind: trigger.button.writeKind } : {},
      );
    }

    if (onScreen.length) {
      const expect = onScreen
        .map((g) => ({ type: 'columns', includes: headerColumns(g.columns), ordered: true, ...(g.name && { grid: g.name }) }))
        .filter((e) => e.includes.length);
      add('D', '그리드 컬럼 구성과 순서', 'grid', [open, idle, ...searchSteps], [noError, ...expect]);
    }

    for (const button of model.buttons.filter((b) => b.kind === 'write')) {
      add(
        'D',
        `쓰기: ${button.label}`,
        'write',
        // Skeleton: the data to enter and the record to pick must be filled in before it can run.
        [open, idle, { do: 'click', label: button.label, guard: 'write' }, idle],
        [noError],
        { write: true, writeKind: button.writeKind, skeleton: true },
      );
    }
  }

  return {
    menuCd: menu.menuCd,
    ...(key !== menu.menuCd && { key }),
    menuName: menu.menuName,
    path: menu.path,
    status: menu.status,
    legacy: { xfdl: menu.xfdl },
    portal: { route: menu.route },
    tier: deep ? 'deep' : 'smoke',
    navigation: menu.navigation,
    source: menu.source,
    model,
    ...(gaps.length && { gaps }),
    cases,
  };
}
