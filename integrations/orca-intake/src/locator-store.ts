import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openState } from './local.ts';
import { directoryStamp } from './directory-db.ts';
import { sourceName, validateSample } from './locator-source.ts';
import type { Site } from './review-types';
import type { Catalog, LocatorSource, Menu, Plan } from './locator-types';

const schema = `
CREATE TABLE IF NOT EXISTS locator_catalogs (
  target TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0),
  body TEXT NOT NULL, at TEXT NOT NULL, digest TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS locator_plans (
  target TEXT NOT NULL, case_key TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
  plan_id TEXT NOT NULL, body TEXT NOT NULL, checksum TEXT NOT NULL,
  PRIMARY KEY(target,case_key,revision), UNIQUE(target,case_key,plan_id)
) STRICT;`;

type Update = { menus?: Menu[]; sources?: LocatorSource[]; replace?: boolean };
type PlanRow = { plan_id: string; revision: number; body: string; checksum: string };
const MiB = 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const isHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const stale = () => Error('本地索引或清单已经变更，请重新定位并核对范围。');
const invalid = () => Error('本地索引或计划资料校验失败，请核对原始资料。');
const conflict = () => Error('同一编号或文件名对应不同内容，请核对后显式替换对应集合。');

function object(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalid();
  for (const name of Reflect.ownKeys(value)) {
    const p = Object.getOwnPropertyDescriptor(value, name)!;
    if (typeof name !== 'string' || !fields.includes(name) || !p.enumerable || !('value' in p)) {
      throw Error('请检查输入记录的字段名称与类型。');
    }
  }
}
function array<T>(items: T[], max: number): T[] {
  if (!Array.isArray(items) || items.length > max || Object.getPrototypeOf(items) !== Array.prototype ||
      Reflect.ownKeys(items).length !== items.length + 1) throw Error('输入列表格式不正确或超过限制。');
  for (let i = 0; i < items.length; i++) {
    const p = Object.getOwnPropertyDescriptor(items, i);
    if (!p?.enumerable || !('value' in p)) throw invalid();
  }
  return items;
}
function label(v: unknown, limit: number, empty = false, multiline = false): string {
  if (typeof v !== 'string' || (!empty && !v.trim()) || v.length > limit ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(v) ||
      (!multiline && /[\t\r\n]/.test(v))) throw Error('资料字段为空、含控制字符或长度超限。');
  return v;
}
function targetSite(site: Site): Site {
  return { hospital: label(site?.hospital, 180), campus: label(site?.campus, 180, true), version: label(site?.version, 160, true) };
}
function verifySite(a: Site, b: Site) {
  if (a?.hospital !== b.hospital || a?.campus !== b.campus || a?.version !== b.version) {
    throw Error('医院、院区或版本不同，请使用本单适用的资料。');
  }
}

function menu(value: Menu, site: Site): Menu {
  object(value, ['hospital','campus','version','id','name','path','file','params','script','permission','enabled','aliases']);
  verifySite(value, site);
  if (typeof value.enabled !== 'boolean') throw Error('菜单启用状态无效。');
  const id = label(value.id, 160);
  if (id !== id.trim()) throw Error('菜单编号不能带首尾空白。');
  return {
    ...site, id, name: label(value.name, 360), path: label(value.path, 1024, true),
    file: sourceName(value.file, 'resource'), params: label(value.params, 1024, true),
    script: label(value.script, 4096, true, true), permission: label(value.permission, 240, true),
    enabled: value.enabled, aliases: array(value.aliases, 64).map(s => label(s, 240)),
  };
}

function prepare(input: Update, site: Site): Update {
  object(input, ['menus', 'sources', 'replace']);
  if (input.replace !== undefined && typeof input.replace !== 'boolean') throw invalid();
  if (!Object.hasOwn(input, 'menus') && !Object.hasOwn(input, 'sources')) throw Error('请选择菜单或样本。');
  const out: Update = { replace: input.replace };
  if (Object.hasOwn(input, 'menus')) {
    out.menus = array(input.menus!, 2000).map(m => menu(m, site));
    if (!out.menus.length && !out.replace) throw Error('请选择要追加的菜单。');
    if (Buffer.byteLength(JSON.stringify(out.menus)) > 196_000) throw Error('菜单过多，请按模块缩小范围。');
  }
  if (Object.hasOwn(input, 'sources')) {
    const samples = array(input.sources!, 40);
    let bytes = 0;
    if (!samples.length && !out.replace) throw Error('请选择要追加的样本。');
    out.sources = samples.map(item => {
      object(item, ['file','sha256','text','bytes','unknownEncoding','truncated']);
      if ((bytes += item.bytes) > 16 * MiB) throw Error('本批样本超过 16 MiB。');
      return validateSample(item);
    });
  }
  return out;
}

function combine<T>(prior: T[], input: T[] | undefined, replace: boolean, identity: (x: T) => string) {
  if (input === undefined) return prior;
  const map = new Map<string, T>();
  for (const item of [...(replace ? [] : prior), ...input]) {
    const key = identity(item).toLowerCase();
    const old = map.get(key);
    if (old && JSON.stringify(old) !== JSON.stringify(item)) throw conflict();
    if (!old) map.set(key, item);
  }
  // Keep catalog order independent of picker order without using a locale-dependent collation.
  return [...map].sort(([a], [b]) => a === b ? 0 : a < b ? -1 : 1).map(([, item]) => item);
}

function encode(menus: Menu[], sources: LocatorSource[]) {
  if (menus.length > 2000 || Buffer.byteLength(JSON.stringify(menus)) > 196_000) {
    throw Error('当前范围的菜单超过数量或 196000 字节上限，请缩小模块。');
  }
  if (sources.length > 160 || sources.reduce((sum, item) => sum + item.bytes, 0) > 32 * MiB) {
    throw Error('本地索引累计最多 160 个样本、32 MiB，请缩小范围。');
  }
  return JSON.stringify({ menus, sources });
}

function catalogHash(target: string, version: number, body: string) {
  return createHash('sha256').update(target + ':' + version + ':').update(body).digest('hex');
}
function current(db: DatabaseSync, target: string): Catalog {
  const row = db.prepare('SELECT * FROM locator_catalogs WHERE target=?').get(target);
  if (!row) {
    return { revision: 0, at: '', menus: [], sources: [], digest: catalogHash(target, 0, encode([], [])) };
  }
  if (typeof row.body !== 'string' || typeof row.revision !== 'number' || typeof row.at !== 'string' ||
      !isHash(row.digest) || catalogHash(target, row.revision, row.body) !== row.digest) throw invalid();
  const { menus, sources } = JSON.parse(row.body);
  return { revision: row.revision, at: row.at, menus, sources, digest: row.digest };
}

function strictNames(items: string[]) {
  const keys = new Set<string>();
  for (const name of array(items, 40)) {
    const key = sourceName(name, 'request').toLowerCase();
    if (keys.has(key)) throw Error('计划中存在重复文件。');
    keys.add(key);
  }
  return keys;
}

// Preserve query/result property order byte-for-byte after JSON serialization.
// The worker compares precisely this representation on every use of a plan.
function validatePlan(input: Plan, site: Site) {
  if (!input || !isHash(input.id) || !isHash(input.reviewDigest) || !isHash(input.catalog) ||
      (input.previous !== undefined && !isHash(input.previous)) ||
      typeof input.at !== 'string' || !Number.isFinite(Date.parse(input.at)) ||
      !Number.isSafeInteger(input.revision) || input.revision < 1) throw invalid();
  verifySite(input.site, site);
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > 190_000) throw Error('计划超过 190000 字节，请缩小范围。');
  const plan = JSON.parse(body) as Plan;
  if (!plan.query || !plan.result || !plan.entry || plan.result.entry !== plan.entry ||
      (plan.sourceOnly === true ? plan.development?.length !== 0 : !plan.development?.length) || !plan.files?.length || !Array.isArray(plan.result.files)) throw invalid();
  label(plan.reason, 4096, false, true);
  array(plan.development, 40).forEach(id => label(id, 64));
  const files = strictNames(plan.files);
  if (!plan.files.includes(plan.entry)) throw Error('已确认入口不在取码清单中。');
  if (plan.query.entry) sourceName(plan.query.entry, 'request');
  strictNames(plan.query.extras);
  for (const blocked of strictNames(plan.query.excluded)) {
    if (files.has(blocked)) throw Error('计划包含已排除的文件。');
  }
  const targets = plan.result.files.filter(f => f.purpose === 'fetch').map(f => f.file);
  if (JSON.stringify(targets) !== JSON.stringify(plan.files)) throw Error('文件清单与定位结果不一致。');
  return { plan, body };
}

function checksum(target: string, caseKey: string, raw: string) {
  return hash(JSON.stringify([target, caseKey, raw]));
}
function readPlan(row: PlanRow, target: string, caseKey: string) {
  if (checksum(target, caseKey, row.body) !== row.checksum) throw invalid();
  const plan = JSON.parse(row.body) as Plan;
  if (plan.id !== row.plan_id || plan.revision !== row.revision) throw invalid();
  return plan;
}

async function use<T>(home: string, write: boolean, action: (db: DatabaseSync) => T): Promise<T> {
  const db = await openState(home);
  try {
    db.exec(schema);
    // No await while holding a writer lock. authorize and persist atomically.
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = action(db);
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code) throw Error('本地索引写入或读取失败，请检查磁盘空间和占用情况。');
    throw e;
  } finally { db.close(); }
}

export function locatorStore(home: string, scope: string, location: Site, caseKey?: string) {
  if (!scope?.trim()) throw Error('账号范围未确定。');
  const site = targetSite(location);
  // With no product version the samples belong to this case alone.
  if (!site.version && !isHash(caseKey)) throw invalid();
  const target = hash(JSON.stringify(site.version ? ['locator/v1', scope, site] : ['locator/case', scope, site, caseKey]));
  return {
    catalog(): Promise<Catalog> {
      return use(home, false, db => current(db, target));
    },
    async append(input: Update, expectedRevision: number): Promise<Catalog> {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw stale();
      const update = prepare(input, site);
      return use(home, true, db => {
        const old = current(db, target);
        if (expectedRevision > old.revision) throw stale();
        const menus = combine(old.menus, update.menus, !!update.replace, item => item.id);
        const sources = combine(old.sources, update.sources, !!update.replace, item => item.file);
        const body = encode(menus, sources);
        if (catalogHash(target, old.revision, body) === old.digest) return old;
        if (old.revision !== expectedRevision) throw stale();
        const revision = old.revision + 1;
        const digest = catalogHash(target, revision, body);
        const at = new Date().toISOString();
        db.prepare(`INSERT INTO locator_catalogs VALUES (?,?,?,?,?) ON CONFLICT(target)
          DO UPDATE SET revision=excluded.revision,body=excluded.body,at=excluded.at,digest=excluded.digest`)
          .run(target, revision, body, at, digest);
        return { revision, at, menus, sources, digest };
      });
    },
    async history(caseKey: string): Promise<Plan[]> {
      if (!isHash(caseKey)) throw Error('需求标识无效。');
      return use(home, false, db => db.prepare(`SELECT * FROM locator_plans
        WHERE target=? AND case_key=? ORDER BY revision DESC`).all(target, caseKey)
        .map(r => readPlan(r as PlanRow, target, caseKey)));
    },
    async save(caseKey: string, value: Plan, expectedRevision: number): Promise<Plan> {
      if (!isHash(caseKey) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw stale();
      const { plan, body } = validatePlan(value, site);
      return use(home, true, db => {
        if (current(db, target).digest !== plan.catalog) throw stale();
        if (plan.query.directory && directoryStamp(db,scope,site)!==plan.query.directory.stamp) throw stale();
        const row = db.prepare(`SELECT * FROM locator_plans WHERE target=? AND case_key=?
          ORDER BY revision DESC LIMIT 1`).get(target, caseKey);
        const before = row && readPlan(row as PlanRow, target, caseKey);
        if (before?.id === plan.id) {
          if (JSON.stringify({ ...plan, at: before.at }) !== JSON.stringify(before)) throw conflict();
          return before;
        }
        if (expectedRevision !== (before?.revision ?? 0) || plan.revision !== expectedRevision + 1 ||
            plan.previous !== before?.id) throw stale();
        db.prepare('INSERT INTO locator_plans VALUES (?,?,?,?,?,?)')
          .run(target, caseKey, plan.revision, plan.id, body, checksum(target, caseKey, body));
        return plan;
      });
    },
  };
}
