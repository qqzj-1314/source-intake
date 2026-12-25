import type { PromptTemplate, RouteKind } from './types.ts';

export const KINDS: RouteKind[] = ['csp', 'js', 'css', 'cls'];
export const KIND_TEXT: Record<string, string> = { csp: 'CSP', js: 'JS', css: 'CSS', cls: 'CLS', attachment: '附件' };
export const DEFAULT_ROUTES: Record<'hisui' | 'flat', Record<RouteKind, string>> = {
  hisui: {
    csp: 'frontend/csp',
    js: 'frontend/scripts/dhcnewpro/dhcemc',
    css: 'frontend/scripts/dhcnewpro/dhcemc/css',
    cls: 'backend',
  },
  flat: { csp: '', js: '', css: '', cls: '' },
};

export const STATUS_TEXT: Record<string, string> = {
  ready: '可导入', same: '内容一致', exists: '同名文件', pending: '待补充', invalid: '无效', conflict: '目标重复',
  written: '已写入', replaced: '已替换', 'skipped-same': '已跳过（一致）', 'skipped-existing': '已跳过（同名）',
  failed: '失败', 'rolled-back': '已回滚', 'rollback-failed': '回滚失败', 'skipped-not-attempted': '未执行',
  blocked: '整批阻塞', completed: '完成', 'no-write': '无写入', 'tracking-failed': '清单保存失败',
};

export const TAB_LABELS: Record<string, string> = {
  requirement: '关联需求',
  bos: 'BOS 查询',
  remote: '拉取代码',
  paste: '粘贴代码',
  'code-preview': '代码预览',
  sources: '来源清单',
  attachments: '需求附件',
  rules: '目录规则',
  history: '已有需求',
  plan: '预览与导入',
  prompts: 'AI 提示词',
};

export const ALL_TAB_IDS = Object.keys(TAB_LABELS);
export const DEFAULT_TABS = ['requirement', 'bos', 'remote', 'paste', 'code-preview'];
export const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp)$/i;

export const PROMPT_FIELDS: Record<string, string> = {
  requirement_id: '需求编号', requirement_title: '需求标题', project_dir: '项目目录',
  requirement_dir: '需求目录', coordinator: '主智能体', executor: '执行智能体',
  reviewer: '审查智能体', execution_rules: '执行规则',
};

export const DELIVERY = '按需求范围修改并验证，报告修改文件、验证结果和未验证项。完成后追加真实进度和下一步，保留原始修改说明。未获授权不提交、不推送、不部署。';
const READ_MATERIALS = '项目目录：{{project_dir}}\n需求：{{requirement_id}} · {{requirement_title}}\n需求目录：{{requirement_dir}}\n请先读需求目录中的 README.md、requirement.json 和修改说明.md，查看 attachments 当前材料及 handoffs 历史交接，核对材料变化和实际源码。';

function orcaTemplate(id: string, name: string, parallel: boolean, review: boolean): PromptTemplate {
  return {
    id, name,
    body: [
      '请在 Orca 中使用 $orchestration 技能。Codex 负责分析需求、拆分任务和最终验收。',
      READ_MATERIALS,
      '仅通过 Orca 原生 worker-start 在当前项目派工，使用 --environment local --worktree current。不要调用 Agents 协作台或用内置子智能体代替指定执行端。',
      parallel
        ? '先确定前后端接口，再并行启动两个 Qoder CLI（--agent qoder）Worker，分别负责前端和后端。明确各自可修改的文件，涉及同一文件时串行处理。'
        : '启动一名 Qoder CLI（--agent qoder）Worker 实施代码修改及自测。',
      '将需求目录、修改范围、约束和验收标准一并交给执行端。等待 worker_done 回执，检查实际差异和测试证据。派工失败时报告原因，不静默更换执行端。',
      ...(review ? ['开发完成后，再启动 DeepSeek Harness（--agent dsh）只读审查实际改动，核对业务逻辑、兼容性和边界条件。收到审查回执后判断问题是否成立。'] : []),
      '需要返工时将问题发回原 Qoder，修复后由 Codex 复核。仅主智能体追加工作交接。',
      DELIVERY,
    ].join('\n\n'),
  };
}

export const BUILT_IN_PROMPTS: PromptTemplate[] = [
  { id: 'general', name: '通用 · 需求开发', body: '请读取“{{requirement_dir}}”中的 README.md、修改说明.md、attachments 当前材料和已有 handoffs 工作交接，复核材料变化及当前源码，接着实现需求并验证。完成后追加真实进度和下一步，保留原始修改说明。' },
  { id: 'codex', name: 'Codex · 独立开发', body: '请由 Codex 自行实施，不要委派或自动派工。\n\n' + READ_MATERIALS + '\n\n' + DELIVERY },
  { id: 'qoder', name: 'Qoder · 独立开发', body: '请由 Qoder 在当前项目独立实施和自测。\n\n' + READ_MATERIALS + '\n\n' + DELIVERY },
  { id: 'board', name: 'Codex · Agents 协作台派工', body: '请由 Codex 规划并通过 Agents 协作台（开发版）按看板默认执行端和模型提交一份工单。跟进原工单并独立验收。\n\n' + READ_MATERIALS + '\n\n' + DELIVERY },
  orcaTemplate('orca-standard', 'Orca · Codex + Qoder', false, false),
  orcaTemplate('orca-review', 'Orca · Qoder 开发 + DeepSeek 审查', false, true),
  orcaTemplate('orca-parallel', 'Orca · 双 Qoder 前后端并行', true, false),
  orcaTemplate('orca-team', 'Orca · 双 Qoder 并行 + DeepSeek 审查', true, true),
  { id: 'analysis', name: '仅分析 · 不修改代码', body: READ_MATERIALS + '\n\n仅分析需求，列出影响范围、待确认事项、实施方案和验收标准。不要改动项目、追加交接、派工或部署。' },
  { id: 'resume', name: '接续 · 上次开发', body: READ_MATERIALS + '\n\n先核对上次交接、当前差异与测试结果，从未完成事项继续，不重复已完成的工作。\n\n' + DELIVERY },
];

export const BOS_BUILTIN_IDS = BUILT_IN_PROMPTS.map(item => item.id);
