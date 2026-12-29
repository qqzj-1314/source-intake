import type { Clause, Conclusion, KnowledgeEntry, ReviewContext, Site, SpecDraft } from '../src/review-types.ts';

export type ReviewExample = { name: string; ctx: ReviewContext; draft: SpecDraft; expected: Conclusion };
const site: Site = { hospital: '演示医院', campus: '东区', version: '模拟版 1.0' };
const verification: KnowledgeEntry = {
  ...site, key: 'demo-consult', revision: 1, kind: 'verification', retired: false,
  title: '本院筛选设置核查', source: '合成测试环境的只读设置清单第 3 项',
  checkedAt: '2026-12-20', validUntil: '2027-01-31',
  content: '示范角色可用会诊人筛选。原值为关闭，列表组件支持按所选医生筛选。',
};
const config: Clause = {
  id: 'AC01', requirement: '按会诊人筛选会诊列表', acceptance: '用甲乙各一条记录选择甲，仅显示甲，清空条件后显示两条。',
  route: 'configuration', reference: {key: verification.key, revision: verification.revision}, basis: '',
  verified: true, permission: true, setting: true, siteVersion: true, owner: '测试人员甲',
  next: '由本院管理员核对并启用既有会诊人筛选选项，使用示范账号回归。',
  rollback: '由管理员还原原值为关闭，清空筛选后复查原列表。',
};
const development: Clause = {
  id: 'AC02', requirement: '导出沿用会诊人筛选', acceptance: '准备甲乙记录并选择甲，导出包含甲的全部记录且不含乙。',
  route: 'development', basis: '本院演示环境核对记录 B，列表设置生效后导出仍含乙，导出工具无对应参数。',
  verified: true, permission: true, setting: true, siteVersion: true, owner: '测试人员乙', next: '', rollback: '',
};

function sample(no: number, name: string, expected: Conclusion, clauses: Clause[],
  entries: KnowledgeEntry[] = [verification]): ReviewExample {
  const scope = clauses.map(c => c.requirement).join('；');
  return structuredClone({
    name, expected,
    ctx: {
      site, entries, today: '2026-12-29', material: 'synthetic-' + no,
      info: {
        source: 'manual', title: name, number: 'DEMO-' + no, hospital: site.hospital,
        summary: scope + '。不改打印。保留原有可见范围。', attachments: [], linked: [],
      },
    },
    draft: {
      ...site, scope, excluded: '不改打印', preserve: '保留原有可见范围',
      confirmedBy: '', reason: '', clauses, attachments: [],
    },
  });
}

// The expected labels are supplied independently. No rule output is used to build the fixtures.
export const examples: ReviewExample[] = [
  sample(1, '已有筛选配置', 'configuration', [config]),
  sample(2, '跨产品核实预约接口', 'collaboration', [{
    ...development, id: 'AC01', route: 'collaboration', requirement: '将会诊计划衔接到预约流程',
    acceptance: '在测试环境发送同一计划两次，预约端只收到一条预约。',
    basis: '合成接口清单 C 已核实计划端开关、版本和权限，预约端需确认接收策略。',
    next: '预约端负责人确认接口版本、必填项和重复计划处理，记录答复后重判。',
  }], []),
  sample(3, '列表配置和导出缺口', 'partial', [config, development]),
  sample(4, '修复导出缺口', 'development', [{ ...development, id: 'AC01' }], []),
  sample(5, '仅有手册，缺本院核实', 'pending', [{
    ...config, verified: false, permission: false, setting: false, siteVersion: false,
  }], [{...verification, kind: 'manual', title: '产品手册', source: '合成标准版操作指南', content: '标准版可按人筛选。'}]),
];
