import assert from 'node:assert/strict';
import test from 'node:test';
import { assess, propose, validateDraft } from '../src/review-rules.ts';
import type { Conclusion, ReviewContext, SpecDraft, SpecVersion } from '../src/review-types.ts';
import { examples } from './review-examples.ts';

function fixture(expected: Conclusion) { return structuredClone(examples.find(x => x.expected === expected)!); }
function saved(ctx: ReviewContext, draft: SpecDraft): SpecVersion {
  return structuredClone({ revision: (ctx.previous?.revision ?? 0) + 1, material: ctx.material!,
    at: ctx.today, draft, assessment: assess(ctx, draft), digest: 'example', knowledge: 'v1' });
}
function blocked(ctx: ReviewContext, draft: SpecDraft) {
  const result = assess(ctx, draft);
  assert.equal(result.conclusion, 'pending', result.issues.join(' / '));
  assert.deepEqual(result.development, []);
  assert.ok(result.issues.length);
  return result;
}

test('A11 按需求目标提出待核规格，保留排除项、保留行为，不能把显示擅自改成禁止操作', () => {
  const {ctx} = fixture('development');
  ctx.info.title = '显示状态';
  ctx.info.summary = '列表显示状态，不改导出。保留原有操作。';
  const original = structuredClone(ctx.info);
  const draft = propose(ctx);
  assert.equal(draft.scope, '列表显示状态');
  assert.equal(draft.excluded, '不改导出');
  assert.equal(draft.preserve, '保留原有操作');
  assert.deepEqual(draft.clauses, []);
  assert.equal(draft.handling?.route, 'pending');
  blocked(ctx, draft);
  draft.scope = '列表显示状态并禁止操作';
  Object.assign(draft.handling!, { route: 'development', verified: true, siteVersion: true,
    permission: true, setting: true, basis: '本院版本实测无法通过开关限制操作。' });
  const result = blocked(ctx, draft);
  assert.ok(result.changes.some(m => m.includes('禁止操作')));
  draft.confirmedBy = '业务负责人';
  blocked(ctx, draft);
  draft.reason = '演示评审记录 6，明确要求限制操作，并已调整验收条件。';
  const allowed = assess(ctx, draft);
  assert.equal(allowed.conclusion, 'development');
  assert.ok(allowed.changes.some(m => m.includes('业务负责人')));
  assert.deepEqual(ctx.info, original);
});

test('A11 BOS 标题分段只提取明确需求目标，跳过提出人、环境和背景，保留独立约束', () => {
  const {ctx} = fixture('configuration');
  for (const colon of [':', '：']) {
    ctx.info.summary = [
      '【需求提出人】' + colon + '示范人员',
      '【需求背景】' + colon + '查询等待时间太久。保留原有导出权限。',
      '【使用环境】' + colon + '模拟环境',
      '【需求目标】' + colon + '新增按号查询，不改打印。',
      '【排除项】' + colon + '跨院查询',
    ].join('\n');
    const draft = propose(ctx);
    assert.equal(draft.scope, '新增按号查询');
    assert.deepEqual(draft.clauses, []);
    assert.doesNotMatch(draft.scope, /人员|模拟环境|等待/);
    assert.match(draft.excluded, /不改打印/);
    assert.match(draft.excluded, /跨院查询/);
    assert.match(draft.preserve, /原有导出权限/);
    assert.match(ctx.info.summary, /示范人员/);
  }
});

test('A11 原单字段和明确的标准保留为业务范围，整单不允许注入验收项或省略医院核查', () => {
  const {ctx, draft: old} = fixture('development');
  ctx.info.summary = '【需求目标】统计会诊人姓名，总例次\n同意例次\n不同意例次。\n【验收标准】按完成时间统计。';
  const d = propose(ctx);
  assert.deepEqual(d.clauses, []);
  const info = {...ctx.info, summary:'【需求描述】新增会诊统计表【验收标准】结果可导出'};
  assert.equal(propose({...ctx,info}).scope, '新增会诊统计表。结果可导出');
  assert.match(d.scope, /会诊人姓名，总例次[；\n]同意例次[；\n]不同意例次。按完成时间统计/);
  assert.ok(!Object.hasOwn(d.handling!, 'acceptance') && !Object.hasOwn(d.handling!, 'owner'));
  assert.throws(() => validateDraft({...d, clauses: old.clauses}));
  assert.throws(() => validateDraft({...d, handling: {...d.handling, acceptance:'合格'}}));
  assert.throws(() => validateDraft({...d, handling: undefined}));
  const h = d.handling!;
  Object.assign(h, {route:'development', basis:'本院测试环境实测报表无此栏', siteVersion:true, permission:true, setting:true, verified:true});
  assert.deepEqual(assess(ctx, d).development, ['本次范围']);
  blocked(ctx, {...d,scope:'统计会诊；请拆分并核实原单剩余要求'});
  for (const key of ['verified','siteVersion','setting','permission','basis'] as const)
    blocked(ctx, {...d, handling:{...h, [key]:key==='basis' ? '' : false}});
  ctx.previous = saved(ctx, d);
  ctx.site = {...ctx.site, version:'2'};
  const next = propose(ctx);
  assert.equal(next.handling?.verified, false);
  assert.equal(next.handling?.basis, '');
  next.handling = {...h};
  next.confirmedBy = '甲';
  next.reason = '核对了新版本';
  assert.ok(blocked(ctx,next).issues.some(i=>i.includes('重新记录')));
});

test('A12 五份独立标注规格逐一重放，只允许明确的开发缺口', () => {
  assert.equal(new Set(examples.map(x => x.expected)).size, 5);
  for (const {ctx, draft, expected} of examples) {
    const result = assess(ctx, draft);
    assert.equal(result.conclusion, expected);
    assert.deepEqual(result.development, expected === 'partial' ? ['AC02'] : expected === 'development' ? ['AC01'] : []);
    if (expected === 'configuration' || expected === 'partial') {
      assert.match(result.checklist[0], /AC01.+筛选/);
      assert.match(result.checklist[0], /东区/);
      assert.match(result.checklist[0], /还原原值/);
      assert.ok(result.lines[0].sources.some(s => s.includes('只读设置清单')));
    }
    if (expected === 'collaboration') assert.match(result.coordination[0], /预约端负责人/);
  }
});

test('A12 待确认项、协同项均阻断整单准备，不能把半份证据认作部分满足', () => {
  const {ctx, draft} = fixture('partial');
  draft.clauses[0].route = 'pending';
  const partial = blocked(ctx, draft);
  assert.equal(partial.lines[1].result, 'development');
  draft.clauses[0] = fixture('collaboration').draft.clauses[0];
  const result = assess(ctx, draft);
  assert.equal(result.conclusion, 'collaboration');
  assert.deepEqual(result.development, []);
  assert.equal(result.coordination.length, 1);
  draft.clauses[0].next = '';
  blocked(ctx, draft);
});

test('A12 旧版分项规格继续检查原来的验收条件、责任人、配置操作及回退', () => {
  const {ctx, draft} = fixture('configuration');
  for (const key of ['owner', 'requirement', 'acceptance', 'next', 'rollback'] as const) {
    const changed = structuredClone(draft);
    changed.clauses[0][key] = '';
    blocked(ctx, changed);
  }
  draft.clauses[0].acceptance = '正常';
  blocked(ctx, draft);
});

test('A13 本院人工依据和四项核验缺一不可，未找到资料无法推断需开发', () => {
  const {ctx, draft} = fixture('development');
  for (const field of ['verified', 'siteVersion', 'permission', 'setting'] as const) {
    const changed = structuredClone(draft);
    changed.clauses[0][field] = false;
    blocked(ctx, changed);
  }
  for (const basis of ['', '待核实', '未查到配置', '没找到相关记录', '尚未核实', '产品手册第 4 章', '标准版支持该配置']) {
    draft.clauses[0].basis = basis;
    blocked(ctx, draft);
  }
  draft.clauses[0].basis = '测试区设置记录 9 已核实开关为开，实测导出未应用筛选条件。';
  assert.deepEqual(assess(ctx, draft).development, ['AC01']);
  draft.version = '';
  ctx.site.version = '';
  blocked(ctx, draft);
});

test('A13 标准手册不能替代本院核实，人工补证后继续；过期、过版、跨院区证据均不能自动使用', () => {
  const {ctx,draft} = fixture('pending');
  Object.assign(draft.clauses[0], {verified: true, setting: true, permission: true, siteVersion: true});
  blocked(ctx, draft);
  draft.clauses[0].basis = '本院参数清单第 10 项。东区开关已确认，列表可以按人筛选。';
  assert.equal(assess(ctx, draft).conclusion, 'configuration');
  for (const change of [
    { campus: '西区' }, {hospital:'其他医院'}, {version:'模拟版 2.0'}, {revision: 2}, {retired:true},
    {checkedAt: '2026-12-30'}, {validUntil:'2026-12-28'}, {source: ''}, {content: ''},
  ]) {
    const changed = structuredClone(ctx);
    Object.assign(changed.entries[0], change);
    blocked(changed, draft);
  }
  ctx.entries.push({...ctx.entries[0],revision: 2});
  blocked(ctx, draft);
});

test('A13 关联单关键附件同样参与校验，只能确认本版已经保存的原件', () => {
  const {ctx, draft} = fixture('development');
  const linked = {...ctx.info, number:'DEMO-LINKED'};
  ctx.info.linked = [linked];
  linked.attachments = [{id:'file-1', name: '核对.pdf', sourceNumber: linked.number,
    state:'pending', critical:true}];
  blocked(ctx, draft);
  draft.attachments = ['file-1'];
  blocked(ctx, draft);
  linked.attachments[0].state = 'failed';
  blocked(ctx, draft);
  linked.attachments[0].state = 'stored';
  blocked(ctx, draft);
  linked.attachments[0].sha256 = 'b'.repeat(64);
  assert.equal(assess(ctx, draft).conclusion, 'development');
  draft.attachments = ['伪造'];
  blocked(ctx, draft);
  draft.attachments = [];
  linked.attachments[0].state = 'extracted';
  blocked(ctx, draft);
  linked.attachments[0].state = 'verified';
  assert.equal(assess(ctx, draft).conclusion, 'development');
});

test('A14 只改列表扩大为导出同步，需要新的确认依据，反复保存不能把旧确认变成新许可', () => {
  const {ctx, draft} = fixture('configuration');
  ctx.info.summary = '只改列表，不改导出。';
  draft.scope = '只改列表';
  draft.confirmedBy = '甲';
  draft.reason = '上一版仅确认列表';
  ctx.previous = saved(ctx, draft);
  const old = structuredClone(ctx.previous);
  assert.deepEqual(propose(ctx), draft);
  draft.scope = '列表和导出同步';
  draft.clauses.push(fixture('partial').draft.clauses[1]);
  const result = blocked(ctx, draft);
  assert.deepEqual(result.recheck, ['AC01','AC02']);
  assert.ok(result.changes.some(s => /只改列表.*导出同步/.test(s)));
  assert.deepEqual(ctx.previous, old);
  ctx.previous = saved(ctx, draft);
  blocked(ctx, draft);
  ctx.previous = saved(ctx, draft);
  blocked(ctx, draft);
  draft.reason = '评审记录 9，确认扩大至导出，需重验查询和导出一致性。';
  const after = assess(ctx, draft);
  assert.equal(after.conclusion, 'partial');
  assert.deepEqual(after.development, ['AC02']);
  assert.ok(after.changes.some(s => s.includes('评审记录 9')));
  assert.ok(after.recheck.includes('AC01'));
});

test('A14 材料、环境或版本变化时撤销旧证据，连续保存、切编号、清空恢复均不可绕过', () => {
  for (const changed of ['material','campus','version']) {
    const {ctx,draft} = fixture('development');
    ctx.previous = saved(ctx, draft);
    const proof = draft.clauses[0].basis;
    if (changed === 'material') ctx.material = 'second-material';
    else if (changed === 'campus') ctx.site.campus = draft.campus = '西区';
    else ctx.site.version = draft.version = '模拟版 2.0';
    const suggested = propose(ctx);
    assert.ok(suggested.clauses.every(c => !c.verified && !c.basis));
    draft.confirmedBy = '甲';
    draft.reason = '重新确认范围，原有取码授权作废。';
    const first = blocked(ctx, draft);
    assert.ok(first.lines[0].issues.some(s => s.includes('重新记录')));
    ctx.previous = saved(ctx,draft);
    blocked(ctx, draft);
    draft.clauses[0].basis = '';
    ctx.previous = saved(ctx,draft);
    draft.clauses[0].basis = proof;
    blocked(ctx, draft);
    draft.clauses[0].id = 'AC09';
    draft.reason = '确认重新编号，不更改业务口径。';
    blocked(ctx, draft);
    ctx.previous = saved(ctx,draft);
    draft.clauses[0].basis = '补充核实 ' + changed + ' 之后最新只读记录 D，原导出服务未应用筛选。';
    assert.equal(assess(ctx,draft).conclusion, 'development');
  }
});

test('A14 旧核验引用不能参与新材料的自动放行，新版本本院证据可以', () => {
  const {ctx,draft} = fixture('configuration');
  ctx.previous = saved(ctx,draft);
  ctx.material = 'next';
  draft.confirmedBy = '甲';
  draft.reason = '需求附件已重新核实，原配置范围没有变化。';
  ctx.previous = saved(ctx,draft);
  blocked(ctx,draft);
  ctx.entries[0].revision = 2;
  draft.clauses[0].reference!.revision = 2;
  assert.equal(assess(ctx,draft).conclusion,'configuration');
});

test('A14 增加仅供参考的手册不能恢复旧人工依据，再保存同一版本仍保留变更明细', () => {
  const {ctx,draft} = fixture('development');
  ctx.previous = saved(ctx,draft);
  ctx.material = 'next';
  ctx.entries = fixture('pending').ctx.entries;
  draft.clauses[0].reference = {key:ctx.entries[0].key,revision:1};
  draft.confirmedBy = '甲';
  draft.reason = '复查补充附件。';
  blocked(ctx,draft);
  draft.clauses[0].basis = '本院复测导出记录 F，导出忽略筛选。';
  ctx.previous = saved(ctx,draft);
  const again = assess(ctx,draft);
  assert.equal(again.conclusion,'development');
  assert.ok(again.changes.length);
  assert.deepEqual(again,ctx.previous.assessment);
});

test('严校验规格边界，拒绝伪证据、稀疏数组、非法字段、重复编号和数据超限', () => {
  const {draft} = fixture('configuration');
  const first = draft.clauses[0];
  const badClauses = [
    {...first, route:'partial'}, {...first, verified:'true'}, {...first, reference:{key:'x',revision:0}},
    {...first, reference:{key:'x', revision:1, trusted:true}}, {...first, allow:true},
    {...first, id:'__proto__'}, {...first, basis:'x'.repeat(4001)}, {...first, owner:'A\nB'},
  ];
  for (const value of [
    null, undefined, [], {...draft, digest:'claim'}, {...draft, development:['AC01']},
    {...draft, clauses: []}, {...draft, clauses: new Array(1)}, {...draft, attachments:['id','id']},
    {...draft, clauses: [first, {...first, id:'ac01'}]}, {...draft, scope:'a'.repeat(4001)},
    {...draft, confirmedBy:'甲\u202e乙'}, Object.create(draft),
    {...draft, clauses: Array.from({length:41},(_,i) => ({...first,id:'AC'+i}))},
    ...badClauses.map(c => ({...draft, clauses:[c]})),
  ]) assert.throws(() => validateDraft(value));
  let invoked = false;
  Object.defineProperty(first, 'basis', {get(){invoked = true; return '不应读取';}});
  assert.throws(() => validateDraft(draft));
  assert.equal(invoked, false);
});
