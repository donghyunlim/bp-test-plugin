// bpqa run: select menus, run both lanes concurrently, judge, write results and the report.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { judgeCase, judgeParity, summarise } from './judge.mjs';
import { buildReport } from './report.mjs';

const LANES = {
  portal: { module: './portal.mjs', factory: 'createPortalRunner', defaultWorkers: 2 },
  magma: { module: './magma.mjs', factory: 'createMagmaRunner', defaultWorkers: 1 },
};

const localStamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

export function loadTcs(tcDir) {
  if (!existsSync(tcDir)) return [];
  return readdirSync(tcDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(tcDir, f), 'utf8')));
}

/** --menu accepts menuCd, a menu name fragment, or a top-level path fragment ("매출관리"). */
export function selectMenus(tcs, wanted = []) {
  if (!wanted.length) return tcs;
  const hit = (tc, w) => tc.menuCd === w || tc.menuName.includes(w) || (tc.path ?? []).some((p) => p.includes(w));
  return tcs.filter((tc) => wanted.some((w) => hit(tc, String(w))));
}

export function selectCases(tc, { tier, target }) {
  return (tc.cases ?? []).filter((k) => {
    if (tier === 'smoke' && k.tier !== 'smoke') return false;
    return (k.targets ?? ['portal']).includes(target);
  });
}

/** A write case runs only when the workspace allows writing and the menu is listed. */
export function writeAllowed(config, tc, kase) {
  if (!kase.write) return { ok: true };
  const w = config.write ?? {};
  if (w.mode !== 'write') return { ok: false, reason: 'write scope: mode is read' };
  if (!(w.allowMenus ?? []).includes(tc.menuCd)) return { ok: false, reason: `write scope: menu ${tc.menuCd} not in write.allowMenus` };
  if ((w.denyKinds ?? []).includes(kase.writeKind)) return { ok: false, reason: `write scope: kind ${kase.writeKind} denied` };
  if (!(kase.steps ?? []).length || kase.skeleton) return { ok: false, reason: 'write scope: no reviewed steps/cleanup for this case' };
  return { ok: true };
}

const blockedLine = (ctx, tc, kase, target, verdict, reason) => ({
  runId: ctx.runId, menuCd: tc.menuCd, caseId: kase.id, target, verdict, reason, checks: [], observed: {}, shots: [], ms: 0,
  startedAt: new Date().toISOString(), judgedBy: 'machine',
});

async function runLane(target, ctx, menus) {
  const lane = LANES[target];
  let mod;
  try {
    mod = await import(lane.module);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    for (const tc of menus) for (const k of selectCases(tc, { ...ctx, target })) ctx.emit(blockedLine(ctx, tc, k, target, 'blocked', `${target} runner not installed`));
    return;
  }
  const queue = [...menus];
  const workers = Math.max(1, Math.min(Number(ctx.workers?.[target] ?? lane.defaultWorkers), queue.length || 1));
  let shared;
  const one = async (index) => {
    let runner;
    try {
      shared ??= {};
      // One browser for the whole lane; the first worker logs in and the others reuse its state.
      if (mod.launchBrowser) shared.browser ??= mod.launchBrowser(ctx.config, { headless: !ctx.headed });
      runner = await mod[lane.factory](ctx.config, ctx.runDir, { home: ctx.home, index, runId: ctx.runId, browser: await shared.browser, loginState: await shared.login });
      shared.login ??= Promise.resolve(runner.login?.());
      await shared.login;
    } catch (error) {
      // Infrastructure problem (no session, window missing): every remaining case of this lane is blocked, not failed.
      ctx.infra.push(`${target}: ${error.message}`);
      for (let tc = queue.shift(); tc; tc = queue.shift()) {
        for (const k of selectCases(tc, { ...ctx, target })) ctx.emit(blockedLine(ctx, tc, k, target, 'blocked', error.message));
      }
      await runner?.close?.().catch(() => {});
      return;
    }
    for (let tc = queue.shift(); tc; tc = queue.shift()) {
      for (const kase of selectCases(tc, { ...ctx, target })) {
        const gate = writeAllowed(ctx.config, tc, kase);
        if (!gate.ok) { ctx.emit(blockedLine(ctx, tc, kase, target, 'blocked', gate.reason)); continue; }
        const started = Date.now();
        let line;
        try {
          line = await runner.runCase(tc, kase);
        } catch (error) {
          line = { verdict: 'fail', reason: `runner error: ${error.message}`, observed: { errors: [String(error.stack ?? error).slice(0, 600)] } };
        }
        line = { runId: ctx.runId, menuCd: tc.menuCd, caseId: kase.id, target, shots: [], observed: {}, startedAt: new Date(started).toISOString(), ms: Date.now() - started, judgedBy: 'machine', ...line };
        if (!line.verdict) Object.assign(line, judgeCase(kase, line.observed));
        line.checks ??= [];
        line.title = kase.title;
        ctx.emit(line);
      }
    }
    await runner.close?.().catch(() => {});
  };
  // Start the first worker alone so the others can reuse its browser and login.
  const first = one(0);
  if (workers > 1) await Promise.race([first, new Promise((r) => { const t = setInterval(() => { if (shared?.login) { clearInterval(t); shared.login.then(r, r); } }, 50); first.finally(() => { clearInterval(t); r(); }); })]);
  await Promise.all([first, ...Array.from({ length: workers - 1 }, (_, i) => one(i + 1))]);
  await (await shared?.browser)?.close?.().catch(() => {});
}

export async function runCommand({ flags = {}, workspace }) {
  const { config, paths } = workspace;
  const target = flags.target ?? (config.magma?.enabled === false ? 'portal' : 'both');
  const tier = flags.tier ?? 'deep';
  const all = loadTcs(paths.tc);
  if (!all.length) throw new Error(`no TC files in ${paths.tc} (run \`bpqa tc build\`)`);
  const menus = selectMenus(all, flags.menu ?? []).filter((tc) => (flags.status ? tc.status === flags.status : true));
  if (!menus.length) throw new Error(`no menu matches: ${(flags.menu ?? []).join(', ')}`);

  const runId = flags['run-id'] ?? localStamp();
  const runDir = join(paths.runs, runId);
  mkdirSync(join(runDir, 'shots'), { recursive: true });
  const resultsFile = join(runDir, 'results.jsonl');
  const results = [];
  const started = Date.now();
  const tcById = new Map(menus.map((tc) => [tc.menuCd, tc]));
  const ctx = {
    config, home: paths.home, runId, runDir, tier, infra: [], headed: Boolean(flags.headed),
    workers: { portal: flags.workers ?? config.portal?.workers, magma: 1 },
    emit(line) {
      results.push(line);
      appendFileSync(resultsFile, `${JSON.stringify(line)}\n`);
      if (!flags.quiet) console.log(`${line.verdict.padEnd(7)} ${line.target.padEnd(6)} ${line.caseId} ${line.ms}ms ${line.reason ?? ''}`);
    },
  };
  console.log(`run ${runId}: ${menus.length} menus, tier ${tier}, target ${target}`);

  const lanes = target === 'both' ? ['portal', 'magma'] : [target];
  await Promise.all(lanes.map((t) => runLane(t, ctx, menus.filter((tc) => (t === 'magma' ? tc.legacy?.xfdl && !tc.navigation : true)))));

  if (target === 'both') {
    const key = (r) => `${r.caseId}|${r.target}`;
    const index = new Map(results.map((r) => [key(r), r]));
    for (const r of [...results]) {
      if (r.target !== 'portal') continue;
      const kase = tcById.get(r.menuCd)?.cases.find((k) => k.id === r.caseId);
      const parity = kase && judgeParity(kase, r, index.get(`${r.caseId}|magma`));
      if (parity) { parity.title = kase.title; ctx.emit(parity); }
    }
  }

  const summary = { runId, tier, target, menus: menus.length, seconds: Math.round((Date.now() - started) / 1000), infra: ctx.infra, ...summarise(results) };
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
  const report = buildReport({ runDir, results, summary, tcs: menus });
  const t = summary.total;
  console.log(`\n${summary.count} results in ${summary.seconds}s: pass ${t.pass}, fail ${t.fail}, unsure ${t.unsure}, blocked ${t.blocked}, skipped ${t.skipped}`);
  if (ctx.infra.length) console.log(`infrastructure: ${ctx.infra.join(' | ')}`);
  console.log(`report: ${report}`);
  return ctx.infra.length && !t.pass && !t.fail ? 2 : t.fail ? 1 : 0;
}

/** bpqa review [runId]: list rows a model (or person) should look at; bpqa verdict records the answer. */
export function reviewCommand({ flags = {}, positional = [], workspace }) {
  const runDir = resolveRun(workspace.paths.runs, positional[0]);
  const rows = readResults(runDir).filter((r) => r.verdict === 'unsure' || (flags.fails && r.verdict === 'fail'));
  console.log(JSON.stringify(rows.map((r) => ({ caseId: r.caseId, target: r.target, title: r.title, verdict: r.verdict, reason: r.reason, checks: r.checks.filter((c) => c.ok !== true), shots: r.shots.map((s) => join(runDir, s)) })), null, 2));
  return 0;
}

export function verdictCommand({ flags = {}, positional = [], workspace }) {
  const [caseId, target, verdict] = positional;
  if (!caseId || !target || !['pass', 'fail', 'blocked'].includes(verdict)) throw new Error('usage: bpqa verdict <caseId> <portal|magma|parity> <pass|fail|blocked> --reason "…" [--run <runId>]');
  const runDir = resolveRun(workspace.paths.runs, flags.run);
  const rows = readResults(runDir);
  const row = rows.find((r) => r.caseId === caseId && r.target === target);
  if (!row) throw new Error(`no result ${caseId} ${target} in ${runDir}`);
  Object.assign(row, { machineVerdict: row.machineVerdict ?? row.verdict, verdict, reason: flags.reason ?? row.reason, judgedBy: 'model' });
  writeFileSync(join(runDir, 'results.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const summary = { ...JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')), ...summarise(rows) };
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(buildReport({ runDir, results: rows, summary, tcs: loadTcs(workspace.paths.tc) }));
  return 0;
}

export function reportCommand({ positional = [], workspace }) {
  const runDir = resolveRun(workspace.paths.runs, positional[0]);
  const rows = readResults(runDir);
  const summary = { ...JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')), ...summarise(rows) };
  console.log(buildReport({ runDir, results: rows, summary, tcs: loadTcs(workspace.paths.tc) }));
  return 0;
}

export function resolveRun(runsDir, runId) {
  const id = runId && runId !== true ? runId : readdirSync(runsDir).filter((d) => existsSync(join(runsDir, d, 'results.jsonl'))).sort((x, y) => statSync(join(runsDir, x, 'results.jsonl')).mtimeMs - statSync(join(runsDir, y, 'results.jsonl')).mtimeMs).pop();
  if (!id) throw new Error(`no runs in ${runsDir}`);
  return join(runsDir, id);
}

export const readResults = (runDir) => readFileSync(join(runDir, 'results.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
