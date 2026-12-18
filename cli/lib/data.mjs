// Data layer: the database is the oracle for what a screen must show.
// The CLI never connects to a database. It prints the SQL a case needs (`plan`); whoever has database access
// (for example an agent with a database tool) runs it and hands the result back (`record`); the CLI judges.
//
// Case field:  "data": { "database": "Db", "count": "SELECT COUNT(*) …", "rows": "EXEC … | SELECT TOP 5 …",
//                        "ordered": true, "map": { "<screen column>": "DB_COL" | { "col": "DB_COL", "values": { "1": "사용" } } } }
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameText, summarise, verdictOf } from './judge.mjs';
import { buildReport } from './report.mjs';
import { loadTcs, readResults, resolveRun } from './run.mjs';

const digits = (v) => String(v ?? '').replace(/\D/g, '');

/** Screen text vs database value: equal text, equal number, or the same date/time prefix. */
export function sameValue(screen, db, values) {
  if (db === '<masked>') return null;
  const want = values && Object.hasOwn(values, String(db)) ? values[String(db)] : db;
  const a = String(screen ?? '').trim();
  const b = String(want ?? '').trim();
  if (a === b || sameText(a, b)) return true;
  if (!a && (want === null || b === '')) return true;
  const num = (x) => (/^-?[\d,]+(\.\d+)?$/.test(x) ? Number(x.replace(/,/g, '')) : null);
  if (num(a) !== null && num(a) === num(b)) return true;
  if (/^\d{4}-\d{2}-\d{2}/.test(b) && digits(a).length >= 8) return digits(b).startsWith(digits(a)) || digits(a).startsWith(digits(b).slice(0, 8));
  return false;
}

export function judgeData(kase, portal, result) {
  const spec = kase.data ?? {};
  const obs = portal.observed ?? {};
  const checks = [];
  if (result.count != null) {
    checks.push(obs.rows == null
      ? { type: 'data.rows', ok: null, actual: { screen: null, db: result.count }, expected: 'equal' }
      : { type: 'data.rows', ok: obs.rows === Number(result.count), actual: { screen: obs.rows, db: Number(result.count) }, expected: 'equal' });
  }
  const map = Object.entries(spec.map ?? {});
  if (result.rows?.length && map.length) {
    const head = obs.head ?? [];
    const cols = obs.columns ?? [];
    const diffs = [];
    let compared = 0;
    const n = Math.min(head.length, result.rows.length);
    for (let i = 0; i < n; i += 1) {
      for (const [label, target] of map) {
        const { col, values } = typeof target === 'string' ? { col: target } : target;
        const flat = (x) => String(x).replace(/\s+/g, '');
        const exact = cols.findIndex((c) => flat(c) === flat(label));
        const si = exact >= 0 ? exact : cols.findIndex((c) => sameText(c, label));
        const di = (result.columns ?? []).indexOf(col);
        if (si < 0 || di < 0) { if (i === 0) diffs.push(`${label}: column not found (${si < 0 ? 'screen' : 'db'})`); continue; }
        const same = sameValue(head[i][si], result.rows[i][di], values);
        if (same === null) continue;
        compared += 1;
        if (!same) diffs.push(`row ${i + 1} ${label}: screen "${head[i][si]}" / db "${result.rows[i][di]}"`);
      }
    }
    checks.push({ type: 'data.values', ok: !n || !compared ? null : diffs.length === 0, actual: diffs.slice(0, 6), expected: `${compared} cells equal`, note: diffs[0] ?? (!n ? 'no rows to compare' : '') });
  }
  const verdict = checks.length ? verdictOf(checks) : 'unsure';
  const bad = checks.find((c) => c.ok === false) ?? checks.find((c) => c.ok === null);
  return {
    runId: portal.runId, menuCd: portal.menuCd, caseId: portal.caseId, target: 'data', title: kase.title, verdict,
    reason: bad ? `${bad.type}${bad.note ? `: ${bad.note}` : ''}` : '', checks, observed: { count: result.count ?? null, rows: result.rows?.length ?? 0 },
    shots: portal.shots ?? [], ms: result.elapsed_ms ?? 0, startedAt: new Date().toISOString(), judgedBy: 'machine',
  };
}

function context(workspace, runId) {
  const runDir = resolveRun(workspace.paths.runs, runId);
  const rows = readResults(runDir);
  const cases = new Map(loadTcs(workspace.paths.tc).flatMap((tc) => tc.cases.map((k) => [k.id, k])));
  return { runDir, rows, cases };
}

export function dataCommand({ flags = {}, positional = [], workspace }) {
  const [sub, arg] = positional;
  if (sub === 'plan') {
    const { runDir, rows, cases } = context(workspace, arg ?? flags.run);
    const done = new Set(rows.filter((r) => r.target === 'data').map((r) => r.caseId));
    const plan = rows.filter((r) => r.target === 'portal' && cases.get(r.caseId)?.data && !done.has(r.caseId) && ['pass', 'fail', 'unsure'].includes(r.verdict))
      .map((r) => { const d = cases.get(r.caseId).data; return { caseId: r.caseId, database: d.database, count: d.count ?? null, rows: d.rows ?? null, rowsIsExec: /^\s*EXEC\b/i.test(d.rows ?? '') }; });
    console.log(JSON.stringify({ run: runDir, pending: plan.length, checks: plan }, null, 2));
    return 0;
  }
  if (sub === 'record') {
    if (!arg || !flags.file) throw new Error('usage: bpqa data record <caseId> --file <json: {"count": n, "columns": [...], "rows": [[...]]}> [--run <runId>]');
    const { runDir, rows, cases } = context(workspace, flags.run);
    const portal = rows.find((r) => r.caseId === arg && r.target === 'portal');
    const kase = cases.get(arg);
    if (!portal || !kase?.data) throw new Error(`no portal result with a data spec for ${arg}`);
    const line = judgeData(kase, portal, JSON.parse(readFileSync(flags.file, 'utf8')));
    const kept = rows.filter((r) => !(r.caseId === arg && r.target === 'data'));
    kept.push(line);
    writeFileSync(join(runDir, 'results.jsonl'), kept.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const summary = { ...JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')), ...summarise(kept) };
    writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    buildReport({ runDir, results: kept, summary, tcs: loadTcs(workspace.paths.tc) });
    console.log(`${line.verdict} data ${arg} ${line.reason}`);
    return line.verdict === 'fail' ? 1 : 0;
  }
  throw new Error('usage: bpqa data plan [runId] | bpqa data record <caseId> --file <json>');
}
