import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runBenchmark } from './locator-benchmark-fixtures.ts';

test('A16 逐条重放原桌面 30 个固定输入，核对全部文件、依据和反例', () => {
  const actual = runBenchmark();
  assert.deepEqual(actual.metrics, {total:30, top3:1, coverage:1, rejected:10, precise:20, wrong:0});
  for (const id of ['A','B']) {
    const cohort = actual.cases.filter(row => row.scope === id);
    assert.equal(cohort.length, 15);
    assert.equal(new Set(cohort.map(row => row.query)).size, 15);
    assert.equal(cohort.filter(row => row.label).length, 10);
    for (const row of cohort) {
      if (row.label) {
        assert.equal(row.entry, row.label);
        assert.equal(row.top[0], row.label);
        assert.equal(row.accepted, true);
        assert.deepEqual(row.files.map(f=>f.file).sort(), [...row.required].sort());
        assert.ok(row.files.every(f=>f.reason && f.line>0 && f.sha256));
        assert.equal(row.warnings.length,0);
      } else {
        assert.equal(row.accepted,false);
        assert.ok(row.warnings.length, row.query);
      }
    }
  }
  const proof = JSON.parse(readFileSync(new URL('../evidence/p2b-benchmark.json', import.meta.url), 'utf8'));
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), proof);
});
