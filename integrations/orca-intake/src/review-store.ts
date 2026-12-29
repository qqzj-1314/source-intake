import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openState } from './local.ts';
import type { EvidenceEvent, KnowledgeEntry, Site, SpecVersion } from './review-types';

// Each retained revision includes its event. No mutable "current" pointer can
// move backwards or point to a revision whose receipt has not been committed.
const schema = `
CREATE TABLE IF NOT EXISTS review_evidence (
  account TEXT NOT NULL, site TEXT NOT NULL, code TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
  body TEXT NOT NULL, receipt TEXT NOT NULL, checksum TEXT NOT NULL,
  PRIMARY KEY(account, site, code, revision)
) STRICT;
CREATE TABLE IF NOT EXISTS review_specs (
  account TEXT NOT NULL, case_key TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
  body TEXT NOT NULL, checksum TEXT NOT NULL,
  PRIMARY KEY(account, case_key, revision)
) STRICT;`;

type EvidenceRow = { code: string; revision: number; body: string; receipt: string; checksum: string };
type SpecRow = { revision: number; body: string; checksum: string };
const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const validSha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const integrity = () => Error('资料或历史记录校验失败，请核对本机备份。');
const conflict = () => Error('本单规格已更新，请重新查看最新版本再保存。');
const allowed = new Set(['manual', 'configuration', 'dependency', 'verification']);
const fields = new Set(['key', 'revision', 'hospital', 'campus', 'version', 'kind', 'title', 'source',
  'checkedAt', 'validUntil', 'content', 'retired']);
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const credentials = /(?:\b(?:password|passwd|api[-_]?key|access[-_]?token|authorization|secret|token)|密码|密钥|令牌)\s*[:=：]\s*\S|\bbearer\s+[a-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

function label(input: unknown, name: string, max = 160, empty = false) {
  if (typeof input !== 'string' || (!empty && !input.trim()) || input.length > max ||
      /[\r\n\t]/.test(input) || control.test(input) || credentials.test(input)) {
    throw Error(name + '为空、格式不符或含敏感信息。');
  }
  return input.trim().normalize('NFC');
}

function siteFields(input: Site, requireVersion = false): Site {
  return {
    hospital: label(input?.hospital, '医院', 180),
    campus: label(input?.campus, '院区', 180, true),
    version: label(input?.version, '产品版本', 160, !requireVersion),
  };
}

const siteKey = (site: Site) => sha(JSON.stringify(siteFields(site)));
function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw Error('修订号必须是正整数。');
  return value;
}

function day(value: unknown, name: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw Error(name + '须是有效的年-月-日。');
  }
  return value;
}

function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function knowledge(input: unknown, importing = false): KnowledgeEntry {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw Error('知识条目格式无效。');
  // The editor may submit data, never executable accessors or unregistered fields.
  const clean: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !fields.has(key) || !field?.enumerable || !('value' in field)) {
      throw Error('知识条目含有无效或多余字段。');
    }
    clean[key] = field.value;
  }
  const data = clean as KnowledgeEntry;
  const site = siteFields(data, true);
  const checkedAt = day(data.checkedAt, '核实日期');
  const validUntil = day(data.validUntil, '有效期');
  if (checkedAt > validUntil || (importing && checkedAt > today())) throw Error('核实日期超出有效期或晚于今天。');
  if (!allowed.has(data.kind) || typeof data.retired !== 'boolean') throw Error('知识类型或废弃标记无效。');
  const source = label(data.source, '来源', 1024);
  if (/^(?:javascript|data|file|vbscript):|^\\\\|^https?:\/\/[^\s/]*@/i.test(source)) {
    throw Error('请填写可追溯且不含凭据的文字来源。');
  }
  if (/^https?:/i.test(source)) {
    let url: URL;
    try { url = new URL(source); } catch { throw Error('资料出处链接无效。'); }
    if (!url.hostname || url.username || url.password) throw Error('请提供不含凭据的有效资料出处。');
  }
  if (typeof data.content !== 'string' || !data.content.trim() ||
      data.content.length > 32_768 || control.test(data.content) || credentials.test(data.content)) {
    throw Error('知识正文为空、超出 32768 字符或含敏感信息。');
  }
  // Rebuild in canonical property order. JSON.stringify(entries) is part of
  // the user's reviewed input and must be independent of original JSON order.
  return {
    key: label(data.key, '知识编码', 160), revision: revision(data.revision), ...site,
    title: label(data.title, '知识标题', 320), kind: data.kind, source, checkedAt, validUntil,
    content: data.content.trim().replace(/\r\n?/g, '\n'), retired: data.retired,
  };
}

function specInput(value: SpecVersion): SpecVersion {
  if (!value || !validSha(value.material) || !validSha(value.digest) || !validSha(value.knowledge) ||
      !value.draft || !Array.isArray(value.draft.clauses) || !Array.isArray(value.draft.attachments) ||
      !value.assessment || !Array.isArray(value.assessment.lines) || typeof value.at !== 'string' ||
      !Number.isFinite(Date.parse(value.at))) throw Error('规格内容、时间或依据摘要无效。');
  revision(value.revision);
  siteFields(value.draft);
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload, 'utf8') > 1024 * 1024) throw Error('单份规格超过 1 MiB，请缩小引用范围。');
  return JSON.parse(payload) as SpecVersion;
}

function decoded(row: EvidenceRow, account: string, site: string) {
  const { code, revision, body, receipt, checksum } = row;
  if (sha(JSON.stringify([account, site, code, revision, body, receipt])) !== checksum) throw integrity();
  const entry = knowledge(JSON.parse(body));
  const event = JSON.parse(receipt) as EvidenceEvent;
  if (entry.key !== code || entry.revision !== revision || event.key !== code ||
      event.revision !== revision || siteKey(entry) !== site) throw integrity();
  return { entry, event };
}

function snapshot(row: SpecRow, account: string, key: string) {
  if (sha(JSON.stringify([account, key, row.revision, row.body])) !== row.checksum) throw integrity();
  const value = specInput(JSON.parse(row.body));
  if (value.revision !== row.revision) throw integrity();
  return value;
}

// All SQL operations inside a transaction are synchronous. A second window
// cannot update the catalog between the knowledge check and the spec insert.
async function use<T>(home: string, write: boolean, op: (db: DatabaseSync) => T): Promise<T> {
  const db = await openState(home);
  try {
    db.exec(schema);
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = op(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw Error('本机资料库暂不可用，请刷新后重试。');
    throw error;
  } finally { db.close(); }
}

function lookup(db: DatabaseSync, account: string, site: string, code: string, version?: number) {
  const row = version === undefined
    ? db.prepare(`SELECT * FROM review_evidence WHERE account=? AND site=? AND code=?
        ORDER BY revision DESC LIMIT 1`).get(account, site, code)
    : db.prepare('SELECT * FROM review_evidence WHERE account=? AND site=? AND code=? AND revision=?')
        .get(account, site, code, version);
  return row ? decoded(row as EvidenceRow, account, site) : undefined;
}

function append(db: DatabaseSync, account: string, site: string, entry: KnowledgeEntry, event: EvidenceEvent) {
  // The entire selection must remain reviewable within Orca's message limit.
  // Reject an oversized replacement before inserting it, including restores.
  const others=latest(db,account,site).filter(row=>row.key!==entry.key)
  if(Buffer.byteLength(JSON.stringify([...others,entry]))>280_000)
    throw Error('当前院区和版本的资料摘要过多，请缩短内容，保留关键结论和来源。')
  const body = JSON.stringify(entry);
  const receipt = JSON.stringify(event);
  const checksum = sha(JSON.stringify([account, site, entry.key, entry.revision, body, receipt]));
  db.prepare('INSERT INTO review_evidence VALUES (?,?,?,?,?,?,?)').run(
    account, site, entry.key, entry.revision, body, receipt, checksum);
  return entry;
}

function latest(db: DatabaseSync, account: string, site: string) {
  // Select the newest revision *including* retirement tombstones. Filtering
  // those rows in SQL first would incorrectly resurrect a superseded entry.
  const rows = db.prepare(`SELECT e.* FROM review_evidence e JOIN
    (SELECT code, MAX(revision) AS last FROM review_evidence WHERE account=? AND site=? GROUP BY code) t
    ON t.code=e.code AND t.last=e.revision
    WHERE e.account=? AND e.site=? ORDER BY e.code COLLATE BINARY`).all(account, site, account, site);
  return rows.map(row => decoded(row as EvidenceRow, account, site).entry);
}

export function reviewStore(home: string, scope: string) {
  if (!scope?.trim()) throw Error('本机账号范围未确定。');
  const account = sha(scope);
  return {
    async catalog(input: Site): Promise<{ entries: KnowledgeEntry[]; events: EvidenceEvent[] }> {
      const target = siteFields(input);
      if (!target.version) return { entries: [], events: [] };
      const site = siteKey(target);
      return use(home, false, db => {
        const entries = latest(db, account, site);
        const rows = db.prepare(`SELECT * FROM review_evidence WHERE account=? AND site=?
          ORDER BY rowid DESC LIMIT 50`).all(account, site);
        return { entries, events: rows.map(row => decoded(row as EvidenceRow, account, site).event) };
      });
    },

    async importEntry(input: unknown, actor: string): Promise<KnowledgeEntry> {
      const user = label(actor, '核实人', 100);
      const entry = knowledge(input, true);
      const site = siteKey(entry);
      return use(home, true, db => {
        const prior = lookup(db, account, site, entry.key)?.entry;
        if (prior && entry.revision < prior.revision) throw Error('不能用旧修订覆盖新资料，请选择恢复操作。');
        if (prior && entry.revision === prior.revision) {
          if (JSON.stringify(prior) !== JSON.stringify(entry)) throw Error('同一修订号存在不同内容，请使用新的修订号。');
          return prior;
        }
        return append(db, account, site, entry, {
          key: entry.key, revision: entry.revision, at: new Date().toISOString(),
          actor: user, action: entry.retired ? 'retire' : 'import',
        });
      });
    },

    async restore(input: Site, key: string, version: number, actor: string): Promise<KnowledgeEntry> {
      const user = label(actor, '恢复人', 100);
      const code = label(key, '知识编码', 160);
      const site = siteKey(siteFields(input, true));
      const from = revision(version);
      return use(home, true, db => {
        const current = lookup(db, account, site, code);
        const old = lookup(db, account, site, code, from)?.entry;
        if (!current || !old || from >= current.entry.revision) throw Error('当前范围没有可恢复的该历史修订。');
        if (current.event.action === 'restore' && current.event.from === from) return current.entry;
        const next = revision(current.entry.revision + 1);
        // Restoring a source never extends its validity or upgrades its status.
        return append(db, account, site, { ...old, revision: next }, {
          key: code, revision: next, action: 'restore', actor: user, at: new Date().toISOString(), from,
        });
      });
    },

    async versions(caseKey: string): Promise<SpecVersion[]> {
      if (!validSha(caseKey)) throw Error('规格档案标识无效。');
      return use(home, false, db => db.prepare(`SELECT * FROM review_specs
        WHERE account=? AND case_key=? ORDER BY revision DESC`).all(account, caseKey)
        .map(row => snapshot(row as SpecRow, account, caseKey)));
    },

    async save(caseKey: string, input: SpecVersion, expectedRevision: number): Promise<SpecVersion> {
      if (!validSha(caseKey)) throw Error('规格档案标识无效。');
      const value = specInput(input);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
          value.revision !== expectedRevision + 1) throw conflict();
      const site = siteKey(value.draft);
      return use(home, true, db => {
        const row = db.prepare(`SELECT * FROM review_specs
          WHERE account=? AND case_key=? ORDER BY revision DESC LIMIT 1`).get(account, caseKey);
        const prior = row && snapshot(row as SpecRow, account, caseKey);
        if ((prior?.revision ?? 0) !== expectedRevision) throw conflict();
        if (prior && siteFields(prior.draft).hospital !== siteFields(value.draft).hospital) {
          throw Error('规格不可跨医院沿用。');
        }
        const entries = latest(db, account, site);
        if (sha(JSON.stringify(entries)) !== value.knowledge) throw Error('核查资料已更新，请先重新评估。');
        const body = JSON.stringify(value);
        const checksum = sha(JSON.stringify([account, caseKey, value.revision, body]));
        db.prepare('INSERT INTO review_specs VALUES (?,?,?,?,?)').run(
          account, caseKey, value.revision, body, checksum);
        return value;
      });
    },
  };
}
