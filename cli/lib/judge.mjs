// Mechanical judgement shared by both runners, plus portal <-> magma parity.
// Runners collect `observed`; this module turns observations + expectations into checks and a verdict.

const norm = (s) => String(s ?? '').replace(/[↕↑↓▲▼△▽]/g, '').replace(/\s+/g, '').replace(/[·.:,()[\]{}*|_\-/]/g, '').toLowerCase();

/** Loose text equality that tolerates OCR noise: same after normalising, or one edit per 6 characters. */
export function sameText(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  if (!x || !y) return false;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) >= 2;
  return editDistance(x, y) <= Math.floor(Math.max(x.length, y.length) / 6);
}

export function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const keep = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = keep;
    }
  }
  return prev[b.length];
}

const compare = (actual, op, value) => {
  switch (op) {
    case '>=': return actual >= value;
    case '>': return actual > value;
    case '<=': return actual <= value;
    case '<': return actual < value;
    case '==': case '=': return actual === value;
    default: return false;
  }
};

/**
 * Evaluate one expectation against observations.
 * Returns { type, ok: true|false|null, actual, expected, note }. ok === null means "cannot tell mechanically".
 */
export function evaluate(expect, observed = {}) {
  const texts = observed.texts ?? [];
  const columns = observed.columns ?? [];
  switch (expect.type) {
    case 'noError': {
      const errors = observed.errors ?? [];
      return { type: 'noError', ok: errors.length === 0, actual: errors.slice(0, 5), expected: [] };
    }
    case 'visible': {
      const hit = texts.some((t) => sameText(t, expect.text) || norm(t).includes(norm(expect.text)));
      return { type: 'visible', ok: hit, actual: hit ? expect.text : null, expected: expect.text };
    }
    case 'columns': {
      if (!columns.length) return { type: 'columns', ok: null, actual: [], expected: expect.includes ?? expect.exact, note: 'no columns observed' };
      const want = expect.exact ?? expect.includes ?? [];
      const missing = want.filter((w) => !columns.some((c) => sameText(c, w)));
      let ok = missing.length === 0;
      let note = missing.length ? `missing: ${missing.join(', ')}` : '';
      if (ok && expect.exact) {
        const order = want.map((w) => columns.findIndex((c) => sameText(c, w)));
        ok = order.every((v, i) => i === 0 || v > order[i - 1]);
        if (!ok) note = 'order differs';
      }
      return { type: 'columns', ok, actual: columns, expected: want, note };
    }
    case 'rows': {
      if (observed.rows == null) return { type: 'rows', ok: null, actual: null, expected: `${expect.op}${expect.value}`, note: 'row count not observed' };
      return { type: 'rows', ok: compare(observed.rows, expect.op ?? '>=', expect.value ?? 0), actual: observed.rows, expected: `${expect.op ?? '>='}${expect.value ?? 0}` };
    }
    case 'popup': {
      const open = observed.popup?.open;
      if (open == null) return { type: 'popup', ok: null, actual: null, expected: expect.title ?? true };
      const titleOk = !expect.title || sameText(observed.popup.title, expect.title) || texts.some((t) => sameText(t, expect.title));
      return { type: 'popup', ok: Boolean(open) && titleOk, actual: observed.popup.title ?? open, expected: expect.title ?? true };
    }
    case 'parity':
      return { type: 'parity', ok: null, actual: null, expected: expect.fields, note: 'judged after both targets ran' };
    default:
      return { type: expect.type, ok: null, actual: null, expected: expect, note: 'unknown expectation' };
  }
}

/** pass: every decidable check ok. fail: any check false. unsure: nothing failed but something undecidable (parity excluded). */
export function verdictOf(checks) {
  if (checks.some((c) => c.ok === false)) return 'fail';
  if (checks.some((c) => c.ok === null && c.type !== 'parity')) return 'unsure';
  return 'pass';
}

export function judgeCase(kase, observed) {
  const checks = (kase.expect ?? []).map((e) => evaluate(e, observed));
  const verdict = verdictOf(checks);
  const firstBad = checks.find((c) => c.ok === false) ?? checks.find((c) => c.ok === null && c.type !== 'parity');
  const reason = firstBad ? `${firstBad.type}${firstBad.note ? `: ${firstBad.note}` : ''}` : '';
  return { checks, verdict, reason };
}

/**
 * Compare the two targets of one case. Row counts must match exactly; columns compare as sets with OCR tolerance;
 * totals compare as numbers. Magma numbers come from OCR, so a mismatch is `unsure` unless both sides are confident.
 */
export function judgeParity(kase, portal, magma) {
  const want = (kase.expect ?? []).find((e) => e.type === 'parity');
  if (!want || !portal || !magma) return null;
  const base = { runId: portal.runId, menuCd: portal.menuCd, caseId: portal.caseId, target: 'parity', shots: [...(portal.shots ?? []), ...(magma.shots ?? [])], ms: 0, startedAt: new Date().toISOString(), judgedBy: 'machine' };
  const usable = (r) => r.verdict === 'pass' || r.verdict === 'fail' || r.verdict === 'unsure';
  if (!usable(portal) || !usable(magma)) {
    return { ...base, verdict: 'blocked', reason: `${!usable(portal) ? 'portal' : 'magma'} ${!usable(portal) ? portal.verdict : magma.verdict}`, checks: [], observed: {} };
  }
  const p = portal.observed ?? {};
  const m = magma.observed ?? {};
  const checks = [];
  for (const field of want.fields ?? ['rows', 'columns']) {
    if (field === 'rows') {
      if (p.rows == null || m.rows == null) checks.push({ type: 'parity.rows', ok: null, actual: { portal: p.rows ?? null, magma: m.rows ?? null }, expected: 'equal' });
      else checks.push({ type: 'parity.rows', ok: p.rows === m.rows, actual: { portal: p.rows, magma: m.rows }, expected: 'equal' });
    } else if (field === 'columns') {
      const pc = p.columns ?? [];
      const mc = m.columns ?? [];
      if (!pc.length || !mc.length) { checks.push({ type: 'parity.columns', ok: null, actual: { portal: pc.length, magma: mc.length }, expected: 'same set' }); continue; }
      const onlyPortal = pc.filter((c) => !mc.some((x) => sameText(x, c)));
      const onlyMagma = mc.filter((c) => !pc.some((x) => sameText(x, c)));
      // Magma columns outside the visible area are not captured, so "only in portal" alone is not a failure.
      const ok = onlyMagma.length === 0 ? (onlyPortal.length === 0 ? true : null) : false;
      checks.push({ type: 'parity.columns', ok, actual: { onlyPortal, onlyMagma }, expected: 'same set', note: onlyMagma.length ? `only in magma: ${onlyMagma.join(', ')}` : onlyPortal.length ? 'portal has more (magma may be scrolled)' : '' });
    } else if (field === 'totals') {
      const pt = p.totals ?? {};
      const mt = m.totals ?? {};
      const keys = Object.keys(pt).filter((k) => Object.keys(mt).some((x) => sameText(x, k)));
      if (!keys.length) { checks.push({ type: 'parity.totals', ok: null, actual: { portal: pt, magma: mt }, expected: 'equal' }); continue; }
      const diffs = keys.filter((k) => toNumber(pt[k]) !== toNumber(mt[Object.keys(mt).find((x) => sameText(x, k))]));
      checks.push({ type: 'parity.totals', ok: diffs.length === 0, actual: { portal: pt, magma: mt }, expected: 'equal', note: diffs.length ? `differs: ${diffs.join(', ')}` : '' });
    }
  }
  const verdict = verdictOf(checks);
  const bad = checks.find((c) => c.ok === false) ?? checks.find((c) => c.ok === null);
  return { ...base, verdict, reason: bad ? `${bad.type}${bad.note ? `: ${bad.note}` : ''}` : '', checks, observed: { portal: { rows: p.rows, columns: p.columns?.length }, magma: { rows: m.rows, columns: m.columns?.length } } };
}

export const toNumber = (v) => {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

export function summarise(results) {
  const by = (key) => results.reduce((acc, r) => { (acc[r[key]] ??= { pass: 0, fail: 0, unsure: 0, blocked: 0, skipped: 0 })[r.verdict] += 1; return acc; }, {});
  const total = { pass: 0, fail: 0, unsure: 0, blocked: 0, skipped: 0 };
  for (const r of results) total[r.verdict] += 1;
  return { total, count: results.length, byTarget: by('target'), byMenu: by('menuCd') };
}
