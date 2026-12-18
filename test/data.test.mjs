import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeData, sameValue } from '../cli/lib/data.mjs';

test('sameValue: numbers, dates, code maps, masked', () => {
  assert.equal(sameValue('1,200', 1200), true);
  assert.equal(sameValue('2030-01-02', '2030-01-02T00:00:00'), true);
  assert.equal(sameValue('사용', 1, { 1: '사용' }), true);
  assert.equal(sameValue('가', '나'), false);
  assert.equal(sameValue('가', '<masked>'), null);
});

test('judgeData compares row count and first rows', () => {
  const kase = { title: '기본 조회', data: { map: { 코드: 'CODE', 이름: 'NAME' } } };
  const portal = { runId: 'r', menuCd: '9001', caseId: '9001-S02', observed: { rows: 2, columns: ['', '코드', '이름'], head: [['', '1', '가'], ['', '2', '나']] } };
  const db = { count: 2, columns: ['CODE', 'NAME'], rows: [[1, '가'], [2, '나']] };
  assert.equal(judgeData(kase, portal, db).verdict, 'pass');
  assert.equal(judgeData(kase, portal, { ...db, count: 3 }).verdict, 'fail');
  assert.equal(judgeData(kase, portal, { ...db, rows: [[1, '가'], [2, '다']] }).verdict, 'fail');
});
