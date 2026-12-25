import { ALL_TAB_IDS, DEFAULT_TABS, TAB_LABELS } from './constants.ts';

export interface WorkspaceTabPreferences {
  defaultActiveTab: string;
  defaultOpenTabs: string[];
  tabOrder: string[];
}

const VALID_TAB_IDS = new Set(ALL_TAB_IDS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function defaultTabPreferences(): WorkspaceTabPreferences {
  return {
    defaultActiveTab: DEFAULT_TABS[0],
    defaultOpenTabs: [...DEFAULT_TABS],
    tabOrder: [...ALL_TAB_IDS],
  };
}

export function sortTabIdsByOrder(ids: string[], tabOrder: string[]): string[] {
  const rank = new Map(tabOrder.map((id, index) => [id, index]));
  return [...ids].sort((a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER));
}

function dedupeValid(ids: unknown[]): string[] {
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && VALID_TAB_IDS.has(id)) seen.add(id);
  }
  return [...seen];
}

export function normalizeTabPreferences(input: unknown): WorkspaceTabPreferences {
  const raw = isPlainObject(input) ? input : {};
  const requestedOrder = Array.isArray(raw.tabOrder) ? dedupeValid(raw.tabOrder) : [];
  const tabOrder = [...requestedOrder, ...ALL_TAB_IDS.filter(id => !requestedOrder.includes(id))];

  const defaultOpenRaw = Array.isArray(raw.defaultOpenTabs) ? dedupeValid(raw.defaultOpenTabs) : [];
  const defaultOpenTabs = sortTabIdsByOrder(defaultOpenRaw.length ? defaultOpenRaw : DEFAULT_TABS, tabOrder);
  const defaultActiveTab = typeof raw.defaultActiveTab === 'string' && defaultOpenTabs.includes(raw.defaultActiveTab)
    ? raw.defaultActiveTab
    : defaultOpenTabs[0];

  return { defaultActiveTab, defaultOpenTabs, tabOrder };
}

export function validateTabPreferences(input: unknown): WorkspaceTabPreferences {
  if (!isPlainObject(input)) throw new Error('工作区页签设置格式不正确');
  if (!Array.isArray(input.defaultOpenTabs) || input.defaultOpenTabs.length === 0) {
    throw new Error('至少保留一个默认打开的页签');
  }
  if (dedupeValid(input.defaultOpenTabs).length === 0) throw new Error('默认打开的页签包含无效项');
  if (typeof input.defaultActiveTab !== 'string' || !(input.defaultActiveTab in TAB_LABELS)) {
    throw new Error('默认激活页签不正确');
  }
  if (input.tabOrder !== undefined && !Array.isArray(input.tabOrder)) throw new Error('页签顺序格式不正确');
  return normalizeTabPreferences(input);
}
