// Fixed inputs, labels, expected file sets and metrics copied from the desktop
// tests/desktop/knowledge-benchmark.test.ts. No live settings or files are used.
import { createHash } from 'node:crypto';
import { locate } from '../src/locator-engine.ts';
import type {LocatorSource} from '../src/locator-types.ts';

const labels = [
  ['Consult', '会诊明细统计', '请为会诊明细统计增加会诊人筛选，导出同步'],
  ['Triage', '预检分诊记录', '急诊的“预检分诊记录”新增绿色通道原因'],
  ['Nurse', '护士执行单', '护士执行单按条码定位就诊，支持打印'],
  ['Drug', '处方明细查询', '改处方明细查询，增加收费状态'],
  ['Stroke', '卒中检诊登记', '卒中检诊登记要加拍照入口'],
  ['Ward', '病区统计报表', '病区统计报表按月统计'],
  ['Blood', '采血排队列表', '采血排队列表支持跨科室显示'],
  ['Audit', '病案归档清单', '医生站里病案归档清单增加筛选'],
  ['Lab', '检验结果浏览', '检验结果浏览元素对齐'],
  ['Print', '补打记录查询', '补打记录查询中展示工号'],
];
const risky = ['同名会诊页', '动态调用页', '无效导出页', '跨目录页面', '找不到的菜单'];

export function runBenchmark() {
  const cases = [];
  for (const id of ['A', 'B']) {
    const sources: LocatorSource[] = [];
    const put = (file: string, text: string) => sources.push({
      file, text, sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text),
    });
    for (const [key, title] of labels) {
      const base = id + key;
      put(base + '.csp', '<title>' + title + '</title>\n<script src="' + base + '.js"></script>');
      put(base + '.js', 'tkMakeServerCall("web.' + base + '","List");\nwindow.open("' + base + 'Xls.csp");');
      put('web.' + base + '.cls', 'Class web.' + base + ' Extends %RegisteredObject {}');
      put(base + 'Xls.csp', '#(##class(web.' + base + ').Export())#');
    }
    for (const tail of ['East', 'West']) put(id + tail + '.csp', '<title>同名会诊页</title>');
    put(id + 'D.csp', '<title>动态调用页</title>\ntkMakeServerCall(dynamicName, "Query")');
    put(id + 'M.csp', '<title>无效导出页</title>\nwindow.open("Missing.csp")');
    put(id + 'P.csp', '<title>跨目录页面</title>\n<script src="../other.js"></script>');
    for (const [key, , query] of [...labels, ...risky.map(q => ['', '', q])]) {
      const base = id + key;
      const label = key ? base + '.csp' : '';
      const required = key ? [label, base + '.js', 'web.' + base + '.cls', base + 'Xls.csp'] : [];
      const result = locate({
        site: { hospital: id + '院', campus: '', version: 'synthetic' },
        sources, menus: [], query: { query, entry: '', menuId: '', params: '', permission: '', extras: [], excluded: [] },
      });
      const files = result.files.filter(f => f.purpose === 'fetch');
      const top = result.candidates.slice(0, 3).map(c => c.file);
      const coverage = required.length ? required.filter(x => files.some(f => f.file === x)).length / required.length : 0;
      const accepted = result.complete || result.firstRound;
      const wrong = accepted && (result.entry !== label || files.some(f => !required.includes(f.file)));
      cases.push({ scope: id, query, label, required, top, coverage, accepted, wrong,
        entry: result.entry, files, links:result.links, warnings:result.issues });
    }
  }
  const positive = cases.filter(c => c.label);
  const metrics = {
    total: cases.length, top3: positive.filter(c => c.top.includes(c.label)).length / positive.length,
    coverage: positive.reduce((a, c) => a + c.coverage, 0) / positive.length,
    rejected: cases.filter(c => !c.label && !c.accepted).length, precise: positive.filter(c => c.accepted).length,
    wrong: cases.filter(c => c.wrong).length,
  };
  return { kind: 'synthetic', metrics, cases };
}
