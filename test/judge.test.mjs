import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate, judgeCase, judgeParity, sameText, summarise } from '../cli/lib/judge.mjs';

test('sameText tolerates spacing, punctuation and small OCR noise', () => {
  assert.ok(sameText('샘플 코드', '샘플코드'));
  assert.ok(sameText('Rep 부서', 'rep부서'));
  assert.ok(sameText('등록일시 ↕', '등록일시'));
  assert.ok(!sameText('이름', '금액'));
});

test('columns: includes and exact order', () => {
  const observed = { columns: ['번호', '이름', '금액'] };
  assert.equal(evaluate({ type: 'columns', includes: ['이름'] }, observed).ok, true);
  assert.equal(evaluate({ type: 'columns', includes: ['주소'] }, observed).ok, false);
  assert.equal(evaluate({ type: 'columns', exact: ['이름', '번호'] }, observed).ok, false);
  assert.equal(evaluate({ type: 'columns', includes: ['이름'] }, {}).ok, null);
});

test('verdict: fail beats unsure, parity alone does not make a case unsure', () => {
  const kase = { expect: [{ type: 'noError' }, { type: 'rows', op: '>=', value: 1 }, { type: 'parity', fields: ['rows'] }] };
  assert.equal(judgeCase(kase, { errors: [], rows: 3 }).verdict, 'pass');
  assert.equal(judgeCase(kase, { errors: [] }).verdict, 'unsure');
  assert.equal(judgeCase(kase, { errors: ['500'], rows: 3 }).verdict, 'fail');
});

test('parity compares rows exactly and columns as sets', () => {
  const kase = { expect: [{ type: 'parity', fields: ['rows', 'columns'] }] };
  const line = (target, observed, verdict = 'pass') => ({ runId: 'r', menuCd: '9001', caseId: '9001-S02', target, verdict, observed, shots: [] });
  assert.equal(judgeParity(kase, line('portal', { rows: 5, columns: ['이름', '금액'] }), line('magma', { rows: 5, columns: ['이 름', '금액'] })).verdict, 'pass');
  assert.equal(judgeParity(kase, line('portal', { rows: 5, columns: ['이름'] }), line('magma', { rows: 4, columns: ['이름'] })).verdict, 'fail');
  assert.equal(judgeParity(kase, line('portal', { rows: 5, columns: ['이름', '금액'] }), line('magma', { rows: 5, columns: ['이름'] })).verdict, 'unsure');
  assert.equal(judgeParity(kase, line('portal', {}, 'blocked'), line('magma', { rows: 1 })).verdict, 'blocked');
});

test('summarise counts by verdict, target and menu', () => {
  const s = summarise([{ verdict: 'pass', target: 'portal', menuCd: '1' }, { verdict: 'fail', target: 'magma', menuCd: '1' }]);
  assert.deepEqual([s.total.pass, s.total.fail, s.byTarget.magma.fail, s.byMenu['1'].pass], [1, 1, 1, 1]);
});
