// PRD markdown (Notion export with HTML tables, or plain markdown) -> menu model.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

// ---------------------------------------------------------------- text

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };

/** Cell/heading markup to one line of plain text. Backticks survive when `keepTicks` is set. */
export function plain(text, { keepTicks = false } = {}) {
  let out = String(text ?? '')
    .replace(/<\/?[a-z][^<>]*>/gi, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, name) => ENTITIES[name]);
  if (!keepTicks) out = out.replace(/`/g, '');
  return out.replace(/\s+/g, ' ').trim();
}

/** Splits on separators outside parentheses. */
function splitTop(text, separators) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')') depth = Math.max(0, depth - 1);
    const hit = depth === 0 && separators.find((s) => text.startsWith(s, i));
    if (hit) {
      parts.push(current);
      current = '';
      i += hit.length - 1;
    } else current += text[i];
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- blocks

/** Flat list of { heads, type: 'table', rows } and { heads, type: 'bullet'|'text', text }. */
export function parseBlocks(markdown) {
  const blocks = [];
  let heads = [];
  const currentHeads = () => heads.map((h) => h.text);
  const source = markdown.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  // Put every HTML table on lines of its own so the line scanner can treat it as a unit.
  const tables = [];
  const text = source.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, body) => {
    tables.push(htmlRows(body));
    return `\n\u0000${tables.length - 1}\n`;
  });
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = plain(heading[2].replace(/\{[^{}]*\}\s*$/, ''));
      heads = [...heads.filter((h) => h.level < level), { level, text: title }];
    } else if (line[0] === '\u0000') {
      const rows = tables[Number(line.slice(1))];
      if (rows.length) blocks.push({ heads: currentHeads(), type: 'table', rows });
    } else if (line.startsWith('|')) {
      const rows = [];
      for (; i < lines.length && lines[i].trim().startsWith('|'); i += 1) {
        const cells = lines[i].trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/);
        if (!cells.every((c) => /^\s*:?-+:?\s*$/.test(c))) rows.push(cells.map((c) => plain(c, { keepTicks: true })));
      }
      i -= 1;
      if (rows.length) blocks.push({ heads: currentHeads(), type: 'table', rows });
    } else {
      const bullet = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
      blocks.push({
        heads: currentHeads(),
        type: bullet ? 'bullet' : 'text',
        text: plain(bullet ? bullet[1] : line, { keepTicks: true }),
      });
    }
  }
  return blocks;
}

function htmlRows(body) {
  const rows = [];
  for (const [, row] of body.matchAll(/<tr\b[^>]*>([\s\S]*?)(?:<\/tr>|(?=<tr\b)|$)/gi)) {
    const cells = [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => plain(m[1], { keepTicks: true }));
    // Some exports keep the markdown separator row ("---") inside the HTML table.
    if (cells.length && !cells.every((c) => /^:?-*:?$/.test(c))) rows.push(cells);
  }
  return rows;
}

// ---------------------------------------------------------------- sections

function sectionOf(block) {
  const header = block.type === 'table' ? plain(block.rows[0][0]) : '';
  for (let i = block.heads.length - 1; i >= 0; i -= 1) {
    const head = block.heads[i];
    let section = null;
    if (/레거시 대응/.test(head)) section = 'legacy';
    else if (/필터 데이터 샘플/.test(head)) section = 'samples';
    else if (/^4뎁스 하위|^하위 (화면|메뉴)/.test(head)) section = 'subScreens';
    else if (/^(조회 ?|검색 ?)?(필터|조건)( 항목)?$/.test(head)) section = 'filters';
    else if (/^버튼/.test(head)) section = 'buttons';
    else if (/^팝업/.test(head)) section = 'popups';
    else if (/리스트|그리드|목록/.test(head) && !/태스크|규칙|기준/.test(head)) section = 'columns';
    else if (/^(권한|AI 참고 데이터|목표|화면\/UX|UI\/UX)/.test(head)) section = 'ignored';
    if (!section) continue;
    // The table's own header outranks a misleading sub heading such as "버튼 동작 > 리스트".
    if (section !== 'ignored' && section !== 'samples' && /^버튼/.test(header)) return 'buttons';
    return section;
  }
  if (block.heads.some((h) => h === '기능')) {
    if (/^버튼/.test(header)) return 'buttons';
    if (/^필터/.test(header)) return 'filters';
  }
  return null;
}

// ---------------------------------------------------------------- values

const EMPTY_VALUE =
  /^(-+|없음|해당 ?없음|적용 ?안 ?함|기본 ?상태|미입력|미선택|미지정|공란|공백|비움|자동 ?입력|빈 ?값|비어 ?있음|-?선택-?|선택 ?필요|화면 선택값|(입력|선택) ?(하지 ?않음|안 ?함|없음))$/;
const UNVERIFIED = /검증 ?필요|확인 ?필요|데이터 ?없음|반환 ?없음|결과 ?없음|소스 기준/;
const DATE = /\d{4}[-./]\d{1,2}(?:[-./]\d{1,2})?/;
const DATE_RANGE = new RegExp(`^(${DATE.source})\\s*(?:~|∼|～|부터|-(?=\\s))\\s*(${DATE.source})`);

/** Documented sample -> value worth typing, or '' when the PRD gives nothing concrete. */
export function cleanSample(raw) {
  const ticked = plain(raw, { keepTicks: true });
  const text = ticked.replace(/`/g, '').trim();
  if (!text || EMPTY_VALUE.test(text) || UNVERIFIED.test(text)) return '';
  const range = DATE_RANGE.exec(text);
  if (range) return `${range[1]} ~ ${range[2]}`;
  const tokens = [...ticked.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  const value = tokens.length ? tokens[0] : text;
  if (EMPTY_VALUE.test(value)) return '';
  // Sentences describe behaviour; they are not values.
  if (value.length > 40 || /(니다|세요)\.?$|\s(클릭|선택)$/.test(value)) return '';
  return value;
}

/** true / false for checkbox wording, null when the text says neither. */
export function checkValue(text) {
  const t = plain(text);
  if (!t || EMPTY_VALUE.test(t)) return null;
  if (/해제|미체크|체크 ?(안|하지)|^(NO|N|아니(요|오)|false)$/i.test(t)) return false;
  if (/체크|선택됨|^(YES|Y|예|true|사용|재직)$/i.test(t)) return true;
  return null;
}

export function classifyInput(input, label, sample, fallback) {
  const t = plain(input);
  const dated = DATE.test(sample) || DATE.test(fallback);
  if (/날짜|일자|기간|시작일|종료일|달력|년월|^월 선택/.test(t)) return 'date';
  if (/체크/.test(t) && !/검색/.test(t)) return 'check';
  if (/텍스트 ?(검색|입력)$|^(숫자|번호|코드)/.test(t)) return dated && /일$|일자|기간/.test(label) ? 'date' : 'text';
  if (/콤보|드롭|라디오|목록|검색형/.test(t)) return 'select';
  if (/검색|찾기|lookup|팝업/i.test(t)) return 'lookup';
  if (dated && /일$|일자|일시|기간|날짜|월$|년월/.test(label)) return 'date';
  if (/선택|고정|combo|select/i.test(t)) return 'select';
  if (!t && (checkValue(sample) !== null || checkValue(fallback) !== null)) return 'check';
  return 'text';
}

// Order matters: the first hit wins. Anything that may change data must end up as `write`.
const WRITE_KINDS = [
  ['payment', /결제|환불|입금|출금|지급|반제|상계|적립|전표|세금계산서|충전|처분|선적용/],
  ['send', /발송|전송|보내기|SMS|쿠폰 ?(발행|발급)|알림|문자/],
  ['approve', /승인|반려|확정|검수|결재/],
  ['delete', /삭제|제거|폐기/],
  ['create', /등록|추가|신규|신청|요청|업로드|첨부|upload|생성|복사|발행|발급/i],
  ['update', /저장|수정|변경|이동|할당|통합|분리|마감|해제|적용|회수|원복|교환|분배|포기|출고|입고|잠금|처리|합산|취소|보류|실행|시작|중지|휴식|대기|설정|전환|입력|배정|재전/],
];
const READ_NOUN = /(내역|이력|상세|상세 ?정보|현황|보기|조회|확인|열기|링크|클릭|찾기|검색|번호|더보기|탭|정보)(\s*\([^)]*\))?$/;
const OPENS = /(팝업|창|화면|페이지|탭).{0,12}(엽니다|열|노출|띄|표시|이동)/;
const WRITE_SENTENCE =
  /(저장|삭제|등록|수정|발송|전송|승인|반려|처리|변경|취소|확정|발행|발급|할당|이동 등록|지급|환불|해제)(합니다|하고|하며|됩니다|을 (실행|요청)|를 (실행|요청))/;

export function writeKindOf(text) {
  return WRITE_KINDS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

/** label + PRD description -> { kind, writeKind? }. Unsure labels lean towards `write`. */
export function classifyButton(label, note = '') {
  const t = plain(label);
  const bare = t.replace(/\s*(버튼|\([^)]*\))$/g, '').trim();
  if (/^(조회|검색|재조회)(\s*\/\s*(조회|검색))?$/.test(bare)) return { kind: 'search' };
  // A one-character typo of the search caption, when the description says it searches.
  if (bare.length === 2 && ['조회', '검색'].some((w) => [...w].filter((ch, i) => ch !== bare[i]).length === 1) && /조회|검색/.test(plain(note))) return { kind: 'search' };
  if (/엑셀|excel|다운로드|download|출력|인쇄|프린트/i.test(t) && !/업로드|upload|이동|등록|추가|삭제|저장$/i.test(t)) {
    return { kind: 'download' };
  }
  if (/^(닫기|초기화|취소|목록|이전|다음)(\s*\/|$)|닫기$|^페이지/.test(bare)) return { kind: 'other' };
  if (!READ_NOUN.test(bare)) {
    const writeKind = writeKindOf(bare);
    if (writeKind) return { kind: 'write', writeKind };
  }
  // The label looks harmless, but the PRD says pressing it changes data.
  const sentence = WRITE_SENTENCE.exec(plain(note));
  if (sentence && !OPENS.test(note)) return { kind: 'write', writeKind: writeKindOf(sentence[1]) ?? 'update' };
  if (READ_NOUN.test(bare) || /선택$/.test(bare) || OPENS.test(note)) return { kind: 'open' };
  return { kind: 'other' };
}

/** Row / header / pager gestures have no button caption that a runner could look for. */
const GESTURE = /더블 ?클릭|두 번|머리글|헤더|(^|\s)행( |$)|행 (선택|열기)|페이지 ?번호|페이지번호|키보드|Enter|(클릭|링크)$|탭( 선택)?$|^열 제목|페이지$|^우측|^이전 ?\/ ?다음|(\/.*){3,}/i;

// ---------------------------------------------------------------- tables -> model

const isNothing = (label) => !label || /^(조회 ?필터|해당 ?없음)$/.test(label) || /없습니다|없음$|단서$|^[-:]+$/.test(label);

const columnIndex = (header, pattern) => header.findIndex((h) => pattern.test(h));

function readFilters(block) {
  if (block.type !== 'table') {
    const m = block.type === 'bullet' && /^`?([^:：`]{1,20})`?\s*[:：]\s*(.+)$/.exec(block.text);
    if (!m || !/입력|선택|체크|날짜|검색/.test(m[2])) return [];
    return [makeFilter({ label: m[1], input: m[2], required: /필수/.test(m[2]) ? '필수' : '', note: m[2] })];
  }
  const header = block.rows[0].map((h) => plain(h));
  const input = columnIndex(header, /입력 ?방식|^입력$|^유형$|컨트롤/);
  let label = columnIndex(header, /^(필터|조회 ?조건|조건|검색 ?조건|항목|필드)/);
  if (label < 0 && input > 0) label = input - 1;
  if (label < 0 || header.length < 2) return [];
  const at = {
    input,
    required: columnIndex(header, /^필수/),
    default: columnIndex(header, /초기 ?값|기본 ?값|디폴트/),
    sample: columnIndex(header, /샘플/),
    note: columnIndex(header, /설명|조회 ?대상|표시 ?내용|비고/),
    tab: columnIndex(header, /^탭$/),
  };
  const cell = (row, i) => (i >= 0 ? (row[i] ?? '') : '');
  return block.rows.slice(1).map((row) =>
    makeFilter({
      label: cell(row, label),
      input: cell(row, at.input),
      required: cell(row, at.required),
      default: cell(row, at.default),
      sample: cell(row, at.sample),
      note: cell(row, at.note),
      tab: cell(row, at.tab),
    }),
  ).filter(Boolean);
}

function makeFilter(raw) {
  const label = plain(raw.label);
  if (isNothing(label) || label.length > 40) return null;
  const sampleText = plain(raw.sample);
  const fallback = plain(raw.default);
  const input = classifyInput(raw.input, label, sampleText, fallback);
  const required = plain(raw.required);
  const filter = {
    label,
    input,
    required: /^(필수|예|Y|O|yes)/i.test(required) && !/확인 필요/.test(required),
    default: fallback,
    sample: input === 'check' && checkValue(raw.sample) !== null ? sampleText : cleanSample(raw.sample),
  };
  // "one of these is required" style rules: a search without any of them is rejected.
  if (!filter.required && /중 ?(하나|1개|한 ?개)|1개 이상|조건부|필요$/.test(required) && !/확인 필요/.test(required)) {
    filter.requiredNote = required;
  }
  if (UNVERIFIED.test(sampleText)) filter.sampleNote = sampleText;
  if (plain(raw.tab)) filter.tab = plain(raw.tab);
  return filter;
}

function readButtons(block) {
  let pairs = [];
  if (block.type === 'table') {
    const header = block.rows[0].map((h) => plain(h));
    const label = Math.max(0, columnIndex(header, /버튼|^동작$/));
    const note = header.findIndex((h, i) => i !== label && /동작|설명|결과/.test(h));
    pairs = block.rows.slice(1).map((row) => [row[label], note >= 0 ? row[note] : '']);
  } else if (block.type === 'bullet') {
    const m = /^([^:：]{1,24})\s*[:：]\s*(.+)$/.exec(block.text) ?? /^`([^`]{1,24})`(?:은|는|을|를)?\s*(.*)$/.exec(block.text);
    if (m) pairs = [[m[1], m[2]]];
  }
  return pairs.flatMap(([rawLabel, rawNote]) => {
    const label = plain(rawLabel);
    if (isNothing(label) || label.length > 40) return [];
    const note = plain(rawNote);
    const button = { label, ...classifyButton(label, note), note };
    if (GESTURE.test(label) || /(버튼|머리글|행|이름)을? ?(선택|클릭)$/.test(label)) button.gesture = true;
    return [button];
  });
}

/** "회원명, 금액(원)을 표시합니다." -> ['회원명', '금액(원)'] */
function columnList(text) {
  const first = plain(text).split(/(?<=니다)\.?\s/)[0].replace(/(을|를|이|가)?\s*(노출|표시|확인|제공|조회|출력)(합니다|됩니다|한다|됨)?\.?$/, '');
  const parts = splitTop(first, [',', '、']);
  return parts.length >= 2 ? parts.flatMap(splitCompound).filter(isColumnName) : [];
}

const splitCompound = (text) => {
  const parts = splitTop(text, [' / ', ', ', ',', '·']);
  return parts.length > 1 && parts.every((p) => p.length >= 2) ? parts : [text];
};

const isColumnName = (text) =>
  !isNothing(text) &&
  text.length <= 30 &&
  !/(니다|하세요)\.?$|[을를] |하고|하며| 시$| 경우|영역에|으로 /.test(text.replace(/\([^)]*\)/g, ''));

function readColumns(block) {
  const heading = block.heads.at(-1) ?? '';
  const main = /^리스트 ?(항목|설명)?$/.test(heading) ? '' : heading.replace(/^[-\s]+/, '');
  if (block.type === 'bullet') {
    const text = plain(block.text);
    // Prose rules ("목록은 ... 정렬합니다.") are not columns; a sentence counts only as a plain name list.
    if (/(니다|세요)\.?$/.test(text) || /다\.\s/.test(text)) {
      const body = text.replace(/^[^:：,]{1,24}\s*[:：]\s*/, '');
      const names = columnList(body);
      const listLike = names.length >= 3 && names.every((n) => n.length <= 16 && n.split(' ').length <= 2 && !/[은는에서고며면]$/.test(n));
      return listLike ? [{ grid: main, names, weak: true }] : [];
    }
    const m = /^([^:：]{1,24})\s*[:：]\s*(.+)$/.exec(text);
    if (m) {
      const list = columnList(m[2]);
      return list.length ? [{ grid: m[1].trim(), names: list }] : [{ grid: main, names: [m[1].trim()].filter(isColumnName) }];
    }
    const names = splitTop(text, [',']).filter(isColumnName);
    return names.length ? [{ grid: main, names }] : [];
  }
  if (block.type !== 'table') return [];
  const header = block.rows[0].map((h) => plain(h));
  // Navigation pages list child menus here, not grid columns.
  if (/^하위 메뉴|^메뉴$/.test(header[0])) return [];
  const area = columnIndex(header, /^(영역|탭|구분|그리드|목록)$/);
  const item = header.findIndex((h, i) => i !== area && /항목|컬럼|^열$/.test(h));
  const note = header.findIndex((h, i) => i !== area && i !== item && /설명|내용|규칙/.test(h));
  const areaText = (row) => plain(row[item >= 0 ? item : note >= 0 ? note : 1] ?? '');
  // "영역 | 설명" where no row lists several names: the first cell is the column itself.
  if (area >= 0 && !(item >= 0 && note >= 0) && !block.rows.slice(1).some((row) => columnList(areaText(row)).length >= 3)) {
    const names = block.rows.slice(1).flatMap((row) => splitCompound(plain(row[area]))).filter(isColumnName);
    return names.length ? [{ grid: main, names }] : [];
  }
  return block.rows.slice(1).flatMap((row) => {
    const name = plain(area >= 0 ? row[area] : '');
    if (area >= 0) {
      const text = areaText(row);
      const listed = columnList(text);
      if (listed.length) return [{ grid: name, names: listed }];
      // area | item | description
      if (item >= 0 && note >= 0 && isColumnName(text)) return [{ grid: name, names: [text] }];
      return [];
    }
    const text = plain(row[item >= 0 ? item : 0]);
    const desc = note >= 0 ? plain(row[note]) : '';
    const summary = /(조회|검색) ?결과의 .*(수|합계|금액)(를|을)/.test(desc);
    return [{ grid: summary ? '\u0000summary' : main, names: splitCompound(text).filter(isColumnName) }];
  });
}

function readPopups(block) {
  if (block.type === 'bullet') {
    const m = /^`?([^:：`]{2,24})`?\s*[:：]\s*(.+)$/.exec(block.text);
    return m && !isNothing(plain(m[1])) ? [{ name: plain(m[1]), trigger: plain(m[2]) }] : [];
  }
  if (block.type !== 'table') return [];
  const header = block.rows[0].map((h) => plain(h));
  const how = columnIndex(header, /여는 ?방법|진입 ?방법|호출/);
  let name = header.findIndex((h, i) => i !== how && /팝업|화면|연계|영역/.test(h));
  if (name < 0) name = how === 0 ? 1 : 0;
  const trigger = how >= 0 ? how : header.findIndex((h, i) => i !== name && /동작|설명/.test(h));
  return block.rows.slice(1).flatMap((row) => {
    const label = plain(row[name]);
    if (isNothing(label) || label.length > 40) return [];
    return [{ name: label, trigger: trigger >= 0 ? plain(row[trigger]) : '' }];
  });
}

function readSubScreens(block) {
  if (block.type !== 'table') return [];
  const header = block.rows[0].map((h) => plain(h));
  const name = Math.max(0, columnIndex(header, /하위 ?(화면|메뉴)/));
  return block.rows.slice(1).flatMap((row) => {
    const text = plain(row[name]);
    const code = /^(\d{4})\s+(.+)$/.exec(text);
    const other = name > 0 ? /\b\d{4}\b/.exec(plain(row[0]))?.[0] : undefined;
    if (isNothing(text)) return [];
    return [{ menuCd: code?.[1] ?? other ?? null, name: code?.[2] ?? text }];
  });
}

/** Extra samples from "조회 가능 필터 데이터 샘플": label -> raw value. */
function readSamples(block) {
  const found = [];
  const pairs = (text) => {
    for (const part of splitTop(plain(text, { keepTicks: true }), [', '])) {
      const m = /^`?([^=`]{1,30})=(.+?)`?$/.exec(part);
      if (m) found.push([plain(m[1]), m[2]]);
    }
  };
  if (block.type === 'table') {
    const header = block.rows[0].map((h) => plain(h));
    const label = columnIndex(header, /^(필터|조회 ?조건|조건|항목)$/);
    const value = header.findIndex((h, i) => i !== label && /샘플|값/.test(h));
    for (const row of block.rows.slice(1)) {
      if (label >= 0 && value >= 0) found.push([plain(row[label]), row[value] ?? '']);
      else row.forEach(pairs);
    }
  } else if (block.type === 'bullet') {
    const m = /^([^:：=]{1,30})\s*[:：]\s*(.+)$/.exec(block.text);
    if (m && !/기준 환경/.test(m[1])) found.push([plain(m[1]), m[2]]);
    else pairs(block.text);
  }
  return found;
}

const uniqueBy = (items, key) => {
  const seen = new Set();
  return items.filter((item) => !seen.has(key(item)) && seen.add(key(item)));
};

// ---------------------------------------------------------------- public API

const NAV_PHRASE =
  /직접 ([가-힣/]+ )?화면(이|은)? ?(없|아니)|업무 화면이 (아니라|아닙니다)|메뉴 그룹(입니다|이라)|분류 메뉴(입니다|$)/m;

/** Parses PRD text. `file` supplies menuCd/name fallbacks from "<cd>-<name>-PRD.md". */
export function parsePrd(markdown, { file = '' } = {}) {
  const text = markdown.normalize('NFC');
  const blocks = parseBlocks(text);
  const fileName = basename(file).normalize('NFC');
  const model = { filters: [], buttons: [], columns: [], popups: [], subScreens: [], grids: [] };
  const legacy = {};
  const samples = [];
  const groups = [];

  for (const block of blocks) {
    const section = sectionOf(block);
    if (section === 'legacy' && block.type === 'table') {
      for (const [key, value] of block.rows) legacy[plain(key)] = plain(value);
    } else if (section === 'filters') model.filters.push(...readFilters(block).filter(Boolean));
    else if (section === 'buttons') model.buttons.push(...readButtons(block));
    else if (section === 'columns') groups.push(...readColumns(block));
    else if (section === 'popups') model.popups.push(...readPopups(block));
    else if (section === 'subScreens') model.subScreens.push(...readSubScreens(block));
    else if (section === 'samples') samples.push(...readSamples(block));
  }

  for (const [label, raw] of samples) {
    for (const filter of model.filters) {
      if (filter.label !== label || filter.sample) continue;
      filter.sample = filter.input === 'check' && checkValue(raw) !== null ? plain(raw) : cleanSample(raw);
    }
  }
  model.filters = uniqueBy(model.filters, (f) => `${f.tab ?? ''}|${f.label}`);
  model.buttons = uniqueBy(model.buttons, (b) => b.label);
  model.popups = uniqueBy(model.popups, (p) => p.name);
  model.subScreens = uniqueBy(model.subScreens, (s) => s.menuCd ?? s.name);
  // Columns guessed from sentences only matter when the PRD has no table or plain list.
  const strong = groups.some((g) => !g.weak && g.names.length);
  for (const { grid, names, weak } of groups) {
    if (weak && strong) continue;
    let target = model.grids.find((g) => g.name === grid);
    if (!target && names.length) model.grids.push((target = { name: grid, columns: [] }));
    for (const name of names) if (!target.columns.includes(name)) target.columns.push(name);
  }
  // Totals shown around the grid are not grid columns.
  model.grids = model.grids.filter((g) => g.name !== '\u0000summary');
  model.columns = [...new Set(model.grids.flatMap((g) => g.columns))];

  // "매출번호 선택" names a cell of the grid, not a button.
  for (const button of model.buttons) {
    const cell = button.label.replace(/ ?선택$/, '');
    if (!['write', 'search'].includes(button.kind) && model.columns.includes(cell)) button.gesture = true;
  }

  const title = blocksTitle(text);
  const fromFile = /^(\d{3,5})-(.+?)-PRD\.md$/.exec(fileName);
  const menuCd = /\d{3,5}/.exec(legacy['메뉴 ID'] ?? '')?.[0] ?? title?.menuCd ?? fromFile?.[1] ?? '';
  const menuName = legacy['메뉴명'] || title?.name || fromFile?.[2]?.replace(/[-_]/g, ' ') || '';
  const path = (legacy['메뉴 경로'] ?? '').split(/\s*>\s*/).map((p) => p.trim()).filter(Boolean);
  const xfdl = extractXfdl(Object.entries(legacy).find(([key]) => /레거시 화면|xplatform/i.test(key))?.[1] ?? '');
  // A legacy screen with nothing parsed is a parsing gap, never a navigation group.
  const navigation = !xfdl && !model.filters.length && !model.columns.length && NAV_PHRASE.test(plain(text));
  if (navigation) model.buttons = [];
  return { menuCd, menuName, path, xfdl, navigation, model };
}

function blocksTitle(text) {
  const m = /^#\s+(\d{3,5})\s+(.+)$/m.exec(text);
  return m && { menuCd: m[1], name: plain(m[2]).replace(/\s*PRD$/, '') };
}

export function extractXfdl(text) {
  return /[A-Za-z0-9_]+::[A-Za-z0-9_/.-]+\.xfdl/.exec(text)?.[0] ?? null;
}

// A backticked absolute path, optionally prefixed by the HTTP verb.
const PATH = '`?(?:GET )?`?(/[a-z][^`\\s|,]*)`';
const ROUTE_PATTERNS = [
  { pattern: new RegExp(`Sales Portal route\\s*(?:\\|\\s*|[:：]\\s*)${PATH}`, 'g') },
  { pattern: new RegExp(`화면 route(?:는|은|:)?\\s*${PATH}`, 'g') },
  { pattern: new RegExp(`entryPath\\s*(?:\\|\\s*|[:：]\\s*)?${PATH}`, 'g') },
  // These phrases are also used for linked screens, so the line must name this menu.
  { pattern: new RegExp(`(?:HTML(?: view)?|Sales Portal) route(?:는|은|:)?\\s*(?:HTML view\\s*)?${PATH}`, 'g'), named: true },
];
const NOT_A_SCREEN = /[{}*<>…]|\.\.\.|\/(search|data|grid-data|export|excel|detail|popup)(\/|\?|$)|^\/(api|internal)\/|^\/dashboard(\?|$|\/)|^\/porting-excluded/;

/** Route of this menu's own screen, or null. Lines that talk about another menu are skipped. */
export function extractRoute(techSpec, menuCd) {
  const lines = techSpec.normalize('NFC').split('\n');
  for (const { pattern, named } of ROUTE_PATTERNS) {
    for (const line of lines) {
      const codes = line.match(/(?<![\d/#-])\d{4}(?![\d-])/g) ?? [];
      if (codes.length && codes[0] !== menuCd) continue;
      for (const [, raw] of line.matchAll(pattern)) {
        const route = raw.replace(/([?&])embedded=[^&]*&?/, '$1').replace(/[?&]$/, '');
        const inPath = /\/(\d{4})$/.exec(route)?.[1];
        if (named && !codes.length && inPath !== menuCd) continue;
        if (!NOT_A_SCREEN.test(route) && (!inPath || inPath === menuCd)) return route;
      }
    }
  }
  return null;
}

/** Java-style route table: constants `NAME = "1234"` and calls `route(x, "/path", NAME, …)`. */
export function parseRouteSource(source) {
  const constants = new Map([...source.matchAll(/String\s+([A-Z][A-Z0-9_]*)\s*=\s*"(\d{3,5})"/g)].map((m) => [m[1], m[2]]));
  const routes = new Map();
  for (const [, route, args] of source.matchAll(/\broute\(\s*\w+\s*,\s*"(\/[^"]*)"\s*,([^;]*?)\)\s*;/g)) {
    for (const arg of args.split(',').map((a) => a.trim())) {
      const menuCd = constants.get(arg) ?? /^"(\d{3,5})"$/.exec(arg)?.[1];
      if (menuCd && !routes.has(menuCd)) routes.set(menuCd, route);
    }
  }
  return routes;
}

/** TSV with a header row -> Map(menuCd -> { name, parent, xfdl }). */
export function parseMenuCatalog(tsv) {
  const [head = '', ...lines] = tsv.normalize('NFC').split(/\r?\n/);
  const header = head.split('\t').map((h) => h.trim());
  const at = (cells, name) => cells[header.indexOf(name)]?.trim() ?? '';
  return new Map(
    lines.filter((l) => l.trim()).map((line) => {
      const cells = line.split('\t');
      return [at(cells, 'menuCd'), { name: at(cells, 'name'), parent: at(cells, 'parentMenuCd'), xfdl: extractXfdl(at(cells, 'xplatformPath')) }];
    }),
  );
}

function catalogPath(catalog, menuCd) {
  const path = [];
  for (let cd = menuCd; catalog.has(cd) && path.length < 10; cd = catalog.get(cd).parent) path.unshift(catalog.get(cd).name);
  return path;
}

/** PRD files below prdRoot/<status>, sorted. Sync leftovers ending in .md.md never match. */
export function listPrds(prdRoot, statuses = ['40-implemented']) {
  return statuses.flatMap((status) => {
    const root = join(prdRoot, status);
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('-PRD.md'))
      .map((e) => ({ status, file: join(e.parentPath, e.name) }))
      .sort((a, b) => (a.file.normalize('NFC') < b.file.normalize('NFC') ? -1 : 1));
  });
}

/** Reads one PRD plus its TECH-SPEC sibling and fills gaps from the catalog and route table. */
export function loadMenu({ file, status }, { prdRoot, catalog = new Map(), routes = new Map() } = {}) {
  const raw = readFileSync(file, 'utf8');
  const menu = parsePrd(raw, { file });
  const techFile = file.replace(/-PRD\.md$/, '-TECH-SPEC.md');
  const tech = existsSync(techFile) ? readFileSync(techFile, 'utf8') : '';
  const entry = catalog.get(menu.menuCd);
  const specRoute = extractRoute(tech, menu.menuCd);
  const techXfdl = extractXfdl(/^\|\s*`?xplatformPath`?\s*\|.*$/im.exec(tech)?.[0] ?? '');
  const path = menu.path.length ? menu.path : catalogPath(catalog, menu.menuCd);
  return {
    ...menu,
    menuName: menu.menuName || entry?.name || menu.menuCd,
    path,
    status,
    xfdl: menu.xfdl ?? techXfdl ?? entry?.xfdl ?? null,
    route: specRoute ?? routes.get(menu.menuCd) ?? null,
    routeFrom: specRoute ? 'tech-spec' : routes.has(menu.menuCd) ? 'route-source' : null,
    source: {
      prd: relative(prdRoot ?? '', file).normalize('NFC'),
      sha1: createHash('sha1').update(raw).digest('hex'),
    },
  };
}
