import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArchiveRecord, CaseInfo, Profile } from './case-types';
import { ensureDirectory, openState } from './local.ts';
import { carryUnchanged, directoryPart, fingerprint, flatten, materials, nameKey, sha, type FileOptions } from './archive-input.ts';

const schema = `
CREATE TABLE IF NOT EXISTS intake_archives (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, root TEXT NOT NULL, path_key TEXT UNIQUE NOT NULL,
  hospital TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL,
  info TEXT NOT NULL, info_hash TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS intake_by_scope ON intake_archives(scope,updated_at);
CREATE TABLE IF NOT EXISTS intake_keys (
  scope TEXT NOT NULL, identity TEXT NOT NULL, archive_id TEXT NOT NULL REFERENCES intake_archives(id),
  PRIMARY KEY(scope,identity)
) STRICT;
CREATE TABLE IF NOT EXISTS intake_versions (
  archive_id TEXT NOT NULL REFERENCES intake_archives(id), version INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, info TEXT NOT NULL, info_hash TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(archive_id,version)
) STRICT;
CREATE TABLE IF NOT EXISTS intake_originals (
  scope TEXT NOT NULL, sha TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(scope,sha)
) STRICT;
CREATE TABLE IF NOT EXISTS intake_groups (
  scope TEXT NOT NULL, alias TEXT NOT NULL, hospital TEXT NOT NULL, PRIMARY KEY(scope,alias)
) STRICT;
CREATE TABLE IF NOT EXISTS intake_operations (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, archive_id TEXT, started_at TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL, retries INTEGER NOT NULL, stage TEXT NOT NULL, outcome TEXT NOT NULL
) STRICT;`;

type Prepared = ReturnType<typeof materials>;
type Head = {
  id: string; root: string; hospital: string; version: number; fingerprint: string;
  info: string; info_hash: string; updated_at: string;
};
const pathKey = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const inside = (parent: string, child: string) =>
  pathKey(parent) === pathKey(child) || pathKey(child).startsWith(pathKey(parent) + path.sep);
const exists = (p: string) => {
  try { return lstatSync(p); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
};
const missing = () => new Error('当前账号下找不到指定的档案或版本。');
const conflict = () => new Error('材料版本已更新，请重新查看并核对后再保存。');
const identity = (info: CaseInfo) => info.source + ':' + nameKey(info.number);

// Never yield while holding an SQLite writer lock. Multiple windows/processes
// use the unique path and identity rows to arbitrate before creating any files.
function transaction<T>(db: DatabaseSync, run: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function withStore<T>(home: string, callback: (db: DatabaseSync) => Promise<T> | T) {
  const db = await openState(home);
  try {
    db.exec(schema);
    return await callback(db);
  } finally { db.close(); }
}

function unpack(row?: Head): ArchiveRecord {
  if (!row?.version) throw missing();
  if (sha(row.info) !== row.info_hash) throw Error('档案内容校验失败。');
  const info = JSON.parse(row.info) as CaseInfo;
  if (fingerprint(info) !== row.fingerprint && fingerprint(info, true) !== row.fingerprint) {
    throw Error('材料版本与快照不一致。');
  }
  return { id: row.id, root: row.root, version: row.version, updatedAt: row.updated_at, fingerprint: row.fingerprint, info };
}

function select(db: DatabaseSync, scope: string, id: string, version?: number) {
  if (!id || (version !== undefined && (!Number.isSafeInteger(version) || version < 1))) throw missing();
  const row = version === undefined
    ? db.prepare('SELECT * FROM intake_archives WHERE scope=? AND id=?').get(scope, id)
    : db.prepare(`SELECT a.id,a.root,v.version,v.fingerprint,v.info,v.info_hash,v.updated_at
        FROM intake_archives a JOIN intake_versions v ON a.id=v.archive_id
        WHERE a.scope=? AND a.id=? AND v.version=?`).get(scope, id, version);
  return unpack(row as Head | undefined);
}

function bytes(db: DatabaseSync, scope: string, digest: string) {
  const raw = db.prepare('SELECT body FROM intake_originals WHERE scope=? AND sha=?').get(scope, digest)?.body;
  if (!(raw instanceof Uint8Array) || sha(raw) !== digest) throw Error('附件原件缺失或校验失败。');
  return raw;
}

// An attachment without new bytes can only reference the same attachment
// already bound to this case. A digest alone is not a capability to read a blob.
function verifyFiles(db: DatabaseSync, scope: string, data: Prepared, prior?: ArchiveRecord) {
  const known = new Map((prior ? flatten(prior.info) : []).map(item => [item.id, item]));
  let size = 0;
  for (const a of flatten(data.info)) {
    if (!a.sha256) continue;
    const supplied = data.blobs.get(a.sha256);
    if (!supplied) {
      const old = known.get(a.id);
      if (!old || old.sourceNumber !== a.sourceNumber || old.sha256 !== a.sha256) {
        throw Error('尚未获取本单附件的原始字节，请重新下载。');
      }
    }
    size += (supplied ?? bytes(db, scope, a.sha256)).byteLength;
    if (size > 64 * 1024 * 1024) throw Error('附件合计超过 64 MiB。');
  }
}

function groupHint(db: DatabaseSync, scope: string, group: string) {
  if (!group?.trim()) return '';
  return String(db.prepare('SELECT hospital FROM intake_groups WHERE scope=? AND alias=?')
    .get(scope, nameKey(group))?.hospital ?? '');
}

function verifyGroup(db: DatabaseSync, scope: string, info: CaseInfo, remember?: boolean) {
  if (!remember || !info.group) return;
  const previous = groupHint(db, scope, info.group);
  const key = nameKey(info.group);
  const explicit = db.prepare('SELECT hospital FROM intake_archives WHERE scope=? AND hospital=? AND version>0 LIMIT 1')
    .get(scope, key);
  if ((previous && nameKey(previous) !== nameKey(info.hospital)) || (explicit && key !== nameKey(info.hospital))) {
    throw Error('发起组已对应其他医院，请核对归属或仅本次使用。');
  }
}

function checkTarget(row: Head, data: Prepared, options: FileOptions) {
  const { info, digest } = data;
  if (row.hospital !== nameKey(info.hospital)) throw Error('同号单据已归属另一家医院，已停止合并。');
  const prior = row.version ? unpack(row) : undefined;
  if (!prior && row.fingerprint !== digest) throw conflict();
  if (prior && identity(prior.info) !== identity(info) &&
      !(options.linkId === prior.id && prior.info.source === 'manual' && info.source === 'BOS')) {
    throw Error('手工单已关联，或所选档案并非可关联的手工单。');
  }
  if (options.expectedVersion !== undefined && options.expectedVersion !== row.version &&
      row.fingerprint !== digest) throw conflict();
  return prior;
}

export function intendedArchiveRoot(profile:Profile,info:CaseInfo){
  const scope=sha(profile.scope)
  return path.resolve(profile.baseDir,directoryPart(info.hospital),directoryPart(info.number)+'-'+sha(scope+':'+identity(info)).slice(0,12))
}
function reserve(db: DatabaseSync, home: string, scope: string, base: string, data: Prepared, options: FileOptions) {
  const { info, digest } = data;
  verifyGroup(db, scope, info, options.remember);
  const key = identity(info);
  const known = db.prepare('SELECT archive_id FROM intake_keys WHERE scope=? AND identity=?').get(scope, key);
  if (options.linkId !== undefined) {
    if (!options.linkId || info.source !== 'BOS') throw Error('请选择需要关联的手工档案。');
    if (known && known.archive_id !== options.linkId) throw Error('该 BOS 单号已有其他档案，不能重复关联。');
  }
  const id = options.linkId ?? known?.archive_id;
  if (id !== undefined) {
    const row = db.prepare('SELECT * FROM intake_archives WHERE scope=? AND id=?').get(scope, id) as Head | undefined;
    if (!row || (options.linkId && !row.version)) throw missing();
    if (row.version) carryUnchanged(data, unpack(row).info);
    const previous = checkTarget(row, data, options);
    verifyFiles(db, scope, data, previous);
    return row;
  }
  if (options.expectedVersion !== undefined && options.expectedVersion !== 0) throw conflict();
  verifyFiles(db, scope, data);
  if (!path.isAbsolute(base) || path.normalize(base) === path.parse(base).root ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(base))) throw Error('请指定本机独立的建档目录。');
  const root = path.resolve(base, directoryPart(info.hospital), directoryPart(info.number) + '-' + sha(scope + ':' + key).slice(0, 12));
  if (inside(root, home)) throw Error('建档目录会包含插件私有资料，请更换父目录。');
  for (const item of db.prepare('SELECT root FROM intake_archives').iterate()) {
    const other = String(item.root);
    if (inside(root, other) || inside(other, root)) throw Error('工作目录与其他档案冲突或相互嵌套。');
  }
  if (exists(root)) throw Error('目标目录已存在且没有本单登记，请核对后再建档。');
  // Version zero is durable but invisible to the list. Retrying the exact same
  // request recovers a crash between reserving the path and writing the entry.
  const row = { id: randomUUID(), root, hospital: nameKey(info.hospital), version: 0,
    fingerprint: digest, info: '', info_hash: '', updated_at: new Date().toISOString() };
  db.prepare('INSERT INTO intake_archives VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    row.id, scope, root, pathKey(root), row.hospital, 0, digest, '', '', row.updated_at);
  db.prepare('INSERT INTO intake_keys VALUES (?,?,?)').run(scope, key, row.id);
  return row;
}

// The worktree has a single, content-free marker. A prior user edit below the
// marker is kept. Existing project files are never overwritten, moved or removed.
function checkEntry(row: Pick<Head, 'id' | 'root' | 'version'>) {
  const { root, id, version } = row;
  const marker = '<!-- orca-intake:' + id + ' -->';
  const name = '需求说明.md';
  const entry = path.join(root, name);
  if (!exists(root)) {
    if (version) throw Error('原工作区目录已移动或缺失，请先核对。');
    mkdirSync(root, { mode: 0o700 });
  }
  const current = lstatSync(root);
  if (!current.isDirectory() || current.isSymbolicLink() || pathKey(realpathSync.native(root)) !== pathKey(root)) {
    throw Error('工作目录并非普通目录或已重定向。');
  }
  if (!exists(entry)) {
    if (version || readdirSync(root).length) throw Error('目录归属无法核实，未改动现有内容。');
    writeFileSync(entry, marker + '\n# 需求说明\n\n请在 Orca 的「我的需求」查看本单原文、关联单和附件。\n' +
      '原始材料保存在本机私有档案。下方可记录本单工作说明。\n', { flag: 'wx', mode: 0o600, flush: true });
  }
  const state = lstatSync(entry);
  if (!state.isFile() || state.isSymbolicLink() || state.nlink !== 1 || state.size > 2 * 1024 * 1024 ||
      readFileSync(entry, 'utf8').split(/\r?\n/, 1)[0] !== marker) {
    throw Error('工作区入口缺失、归属变化或被重定向，请先核实。');
  }
}

function save(db: DatabaseSync, scope: string, claim: Head, data: Prepared, options: FileOptions) {
  const { info, payload, digest, blobs } = data;
  const latest = db.prepare('SELECT * FROM intake_archives WHERE scope=? AND id=?').get(scope, claim.id) as Head;
  if (!latest || latest.root !== claim.root || (latest.version !== claim.version && latest.fingerprint !== digest)) {
    throw conflict();
  }
  verifyGroup(db, scope, info, options.remember);
  const prior = checkTarget(latest, data, options);
  const key = identity(info);
  const mapped = db.prepare('SELECT archive_id FROM intake_keys WHERE scope=? AND identity=?').get(scope, key);
  if (mapped && mapped.archive_id !== latest.id) throw Error('该单据已绑定其他档案。');
  if (!mapped) db.prepare('INSERT INTO intake_keys VALUES (?,?,?)').run(scope, key, latest.id);
  checkEntry(latest);
  if (options.remember && info.group) {
    db.prepare('INSERT OR IGNORE INTO intake_groups VALUES (?,?,?)').run(scope, nameKey(info.group), info.hospital);
  }
  const changed = !prior || digest !== prior.fingerprint;
  const stale = options.expectedVersion !== undefined && options.expectedVersion !== latest.version;
  if (prior && !changed && (stale || latest.info === payload)) return prior;
  const version = latest.version + (changed ? 1 : 0);
  const updatedAt = new Date().toISOString();
  const infoHash = sha(payload);
  if (changed) {
    for (const [hash, value] of blobs) {
      const result = db.prepare('INSERT OR IGNORE INTO intake_originals VALUES (?,?,?)').run(scope, hash, value);
      if (!result.changes) bytes(db, scope, hash);
    }
    db.prepare('INSERT INTO intake_versions VALUES (?,?,?,?,?,?)')
      .run(claim.id, version, digest, payload, infoHash, updatedAt);
  }
  db.prepare(`UPDATE intake_archives SET version=?,fingerprint=?,info=?,info_hash=?,updated_at=?
    WHERE scope=? AND id=?`).run(version, digest, payload, infoHash, updatedAt, scope, claim.id);
  return select(db, scope, claim.id);
}

export function createArchive(home: string, profile: Profile) {
  if (!profile.scope?.trim()) throw Error('未设置当前账号的隔离范围。');
  const scope = sha(profile.scope);
  const base = profile.baseDir;
  return {
    async list(): Promise<ArchiveRecord[]> {
      return withStore(home, db => db.prepare(`SELECT * FROM intake_archives
        WHERE scope=? AND version>0 ORDER BY updated_at DESC,rowid DESC`).all(scope).map(r => unpack(r as Head)));
    },
    async get(id: string, version?: number): Promise<ArchiveRecord> {
      return withStore(home, db => {
        const record = select(db, scope, id, version);
        if (version === undefined) checkEntry(record);
        for (const a of flatten(record.info)) if (a.sha256) bytes(db, scope, a.sha256);
        return record;
      });
    },
    async readAttachment(id: string, version: number, attachmentId: string): Promise<Uint8Array> {
      return withStore(home, db => {
        if (!Number.isSafeInteger(version) || version < 1) throw missing();
        const record = select(db, scope, id, version);
        const item = flatten(record.info).find(a => a.id === attachmentId);
        if (!item?.sha256) throw Error('本版本没有该附件原件。');
        return bytes(db, scope, item.sha256);
      });
    },
    async suggest(group: string): Promise<string> {
      return withStore(home, db => groupHint(db, scope, group));
    },
    async file(info: CaseInfo, options: FileOptions = {}): Promise<ArchiveRecord> {
      const started = Date.now();
      const operation = randomUUID();
      const params = { ...options };
      const data = materials(info, params);
      return withStore(home, async db => {
        let stage = 'reserve';
        let target: Head | undefined;
        db.prepare('INSERT INTO intake_operations VALUES (?,?,?,?,?,?,?,?)').run(
          operation, scope, null, new Date(started).toISOString(), 0, 0, stage, 'pending');
        function log(outcome: string) {
          db.prepare(`UPDATE intake_operations SET archive_id=?, elapsed_ms=?, stage=?, outcome=?
            WHERE id=? AND scope=?`).run(target?.id ?? null, Math.max(0, Date.now() - started),
              stage, outcome, operation, scope);
        }
        try {
          target = transaction(db, () => {
            const claim = reserve(db, home, scope, base, data, params);
            target = claim;
            stage = 'directory';
            log('pending');
            return claim;
          });
          const parent = path.dirname(target.root);
          if (target.version && !exists(parent)) throw Error('原工作区父目录已移动，请先核对。');
          await ensureDirectory(parent);
          stage = 'snapshot';
          const saved = target;
          return transaction(db, () => {
            const result = save(db, scope, saved, data, params);
            stage = 'complete';
            log(result.version === saved.version ? 'reused' : 'saved');
            return result;
          });
        } catch (error) {
          log('failed');
          if ((error as NodeJS.ErrnoException).code) throw Error('本地建档未完成，请检查目录权限、磁盘空间与占用情况再重试。');
          throw error;
        }
      });
    },
  };
}
