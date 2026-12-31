import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArchiveRecord, CaseInfo, Profile } from './case-types';
import { ensureDirectory, openState } from './local.ts';
import { carryUnchanged, fingerprint, flatten, materials, nameKey, sha, type FileOptions } from './archive-input.ts';
import { exists, hasMarker, inside, pathKey, projectRoot, recycle, returnFromBin, stale, unsafe, workspace } from './archive-disk.ts';
import { publishMaterials, type NoteEdit } from './project-materials.ts';
import { readDeliveries } from './round-delivery.ts';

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
CREATE TABLE IF NOT EXISTS intake_retired (
  archive_id TEXT PRIMARY KEY REFERENCES intake_archives(id), retired_at TEXT NOT NULL,
  recycled_to TEXT, successor TEXT UNIQUE REFERENCES intake_archives(id)
) STRICT;
CREATE TABLE IF NOT EXISTS intake_operations (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, archive_id TEXT, started_at TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL, retries INTEGER NOT NULL, stage TEXT NOT NULL, outcome TEXT NOT NULL
) STRICT;`;

type Prepared = ReturnType<typeof materials>;
type Head = {
  id: string; root: string; hospital: string; version: number; fingerprint: string;
  info: string; info_hash: string; updated_at: string;
  restarted?: number; retired_at?: string; recycled_to?: string;
};
const heads = 'SELECT a.*, t.retired_at, t.recycled_to, t.successor, ' +
  'EXISTS(SELECT 1 FROM intake_retired prior WHERE prior.successor=a.id) AS restarted ' +
  'FROM intake_archives a LEFT JOIN intake_retired t ON t.archive_id=a.id ';
const missing = () => new Error('当前账号下找不到指定的档案或版本。');
const conflict = () => new Error('材料版本已更新，请重新查看并核对后再保存。');
const identity = (info: Pick<CaseInfo, 'source' | 'number'>) => info.source + ':' + nameKey(info.number);

// Never yield while holding an SQLite writer lock. Multiple windows/processes
// use the unique path and identity rows to arbitrate before creating any files.
function transaction<T>(db: DatabaseSync, run: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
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
  return { id: row.id, root: row.root, version: row.version, updatedAt: row.updated_at, fingerprint: row.fingerprint, info,
    ...(row.restarted ? {restarted:true} : {}), ...(row.retired_at ? {retiredAt:row.retired_at} : {}),
    ...(row.recycled_to ? {recycledTo:row.recycled_to} : {}) };
}

function select(db: DatabaseSync, scope: string, id: string, version?: number) {
  if (!id || (version !== undefined && (!Number.isSafeInteger(version) || version < 1))) throw missing();
  const row = version === undefined
    ? db.prepare(heads+'WHERE a.scope=? AND a.id=? AND t.archive_id IS NULL').get(scope, id)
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

export function intendedArchiveRoot(profile:Profile,info:CaseInfo,projectName?:string){
  return projectRoot(profile.baseDir,info,projectName)
}
function available(db:DatabaseSync,home:string,root:string,skip=''){
  if (inside(root,home)||inside(home,root)) throw Error('建档目录与插件私有资料重叠，请更换父目录。');
  for (const item of db.prepare('SELECT root FROM intake_archives WHERE id<>? AND id NOT IN (SELECT archive_id FROM intake_retired)').iterate(skip)) {
    const other=String(item.root)
    if(pathKey(root)===pathKey(other))throw Error('项目名称已被其他档案使用，请修改项目名称。')
    if (inside(root,other)||inside(other,root))throw Error('工作目录与其他档案冲突或相互嵌套。');
  }
  if(exists(root))throw Error('目标目录已存在，请修改项目名称。不会合并或覆盖现有文件。')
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
    const row = db.prepare(heads+'WHERE a.scope=? AND a.id=?').get(scope, id) as Head | undefined;
    if (!row || (options.linkId && !row.version)) throw missing();
    if(row.retired_at||options.expectedId && options.expectedId!==row.id||
       row.restarted && !options.expectedId && !options.linkId && options.expectedVersion===0)throw stale();
    if (row.version) carryUnchanged(data, unpack(row).info);
    const previous = checkTarget(row, data, options);
    verifyFiles(db, scope, data, previous);
    return row;
  }
  if (options.expectedVersion !== undefined && options.expectedVersion !== 0) throw conflict();
  verifyFiles(db, scope, data);
  const root=projectRoot(base,info,options.projectName)
  available(db,home,root)
  // Version zero is durable but invisible to the list. Retrying the exact same
  // request recovers a crash between reserving the path and writing the entry.
  const row = { id: randomUUID(), root, hospital: nameKey(info.hospital), version: 0,
    fingerprint: digest, info: '', info_hash: '', updated_at: new Date().toISOString() };
  db.prepare('INSERT INTO intake_archives VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    row.id, scope, root, pathKey(root), row.hospital, 0, digest, '', '', row.updated_at);
  db.prepare('INSERT INTO intake_keys VALUES (?,?,?)').run(scope, key, row.id);
  return row;
}

// Verify the marker before publishing this archive's current project materials.
function checkEntry(row: Pick<Head, 'id' | 'root' | 'version'>,exclusive=false) {
  const { root, id, version } = row;
  const marker = '<!-- orca-intake:' + id + ' -->';
  const name = '需求说明.md';
  const entry = path.join(root, name);
  const create = exclusive || !exists(root);
  if (create) {
    if (version) throw Error('项目目录已移走或删除，请刷新后选择「重新建档」。');
    mkdirSync(root, { mode: 0o700 });
  }
  const current = lstatSync(root);
  if (!current.isDirectory() || current.isSymbolicLink() || pathKey(realpathSync.native(root)) !== pathKey(root)) {
    throw Error('工作目录并非普通目录或已重定向。');
  }
  if (!exists(entry)) {
    if (version || !create || readdirSync(root).length) throw Error('目录归属无法核实，未改动现有内容。');
    writeFileSync(entry, marker + '\n', { flag: 'wx', mode: 0o600, flush: true });
  }
  const state = lstatSync(entry);
  if (!state.isFile() || state.isSymbolicLink() || state.nlink !== 1 || state.size > 2 * 1024 * 1024 ||
      !hasMarker(entry, id)) {
    throw Error('工作区入口缺失、归属变化或被重定向，请先核实。');
  }
}

function save(db: DatabaseSync, scope: string, claim: Head, data: Prepared, options: FileOptions,exclusive=false) {
  const { info, payload, digest, blobs } = data;
  const latest = db.prepare(heads+'WHERE a.scope=? AND a.id=? AND t.archive_id IS NULL').get(scope, claim.id) as Head;
  if (!latest || latest.root !== claim.root || (latest.version !== claim.version && latest.fingerprint !== digest)) {
    throw conflict();
  }
  verifyGroup(db, scope, info, options.remember);
  const prior = checkTarget(latest, data, options);
  const key = identity(info);
  const mapped = db.prepare('SELECT archive_id FROM intake_keys WHERE scope=? AND identity=?').get(scope, key);
  if (mapped && mapped.archive_id !== latest.id) throw Error('该单据已绑定其他档案。');
  if (!mapped) db.prepare('INSERT INTO intake_keys VALUES (?,?,?)').run(scope, key, latest.id);
  if (latest.version) checkEntry(latest);
  if (options.remember && info.group) {
    db.prepare('INSERT OR IGNORE INTO intake_groups VALUES (?,?,?)').run(scope, nameKey(info.group), info.hospital);
  }
  const changed = !prior || digest !== prior.fingerprint;
  // Older installations only had the two root documents. Preserve the outgoing
  // material before an update, even if the user never opened the detail view.
  if (prior && changed) publishMaterials(prior, hash => bytes(db, scope, hash));
  const stale = options.expectedVersion !== undefined && options.expectedVersion !== latest.version;
  if (prior && !changed && (stale || latest.info === payload)) {
    publishMaterials(prior, hash => bytes(db, scope, hash));
    return prior;
  }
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
  const saved = select(db, scope, claim.id);
  // Publish a new directory only after all SQL and material validation succeeds.
  // A reservation retry may use its own marker but never claim an empty stranger.
  if (!latest.version) checkEntry(latest,exclusive);
  publishMaterials(saved, hash => bytes(db, scope, hash));
  return saved;
}

// Retirement preserves the immutable snapshots and original attachment bytes.
// Only the latest generation can be returned to the inbox or filed again.
function candidate(db:DatabaseSync,scope:string,id:string,version:number,expected?:string){
  const head=db.prepare(heads+'WHERE a.scope=? AND a.id=? AND t.successor IS NULL').get(scope,id)
  if(!head||head.version!==version)throw stale()
  const record=unpack(head as Head)
  if(!record.retiredAt&&head.path_key!==pathKey(record.root))throw unsafe()
  const state=workspace(record)
  if(!state.workspaceStamp||state.workspace==='blocked')throw unsafe()
  if(expected!==undefined&&state.workspaceStamp!==expected)throw stale()
  return {record,state}
}
function retire(db:DatabaseSync,scope:string,record:ArchiveRecord,at:string,to?:string){
  // Release the path while keeping the old root and all earlier versions for audit.
  db.prepare('INSERT INTO intake_retired(archive_id,retired_at,recycled_to) VALUES(?,?,?)')
    .run(record.id,at,to??null)
  db.prepare('UPDATE intake_archives SET path_key=? WHERE scope=? AND id=?')
    .run('retired:'+record.id,scope,record.id)
}

export function createArchive(home: string, profile: Profile) {
  if (!profile.scope?.trim()) throw Error('未设置当前账号的隔离范围。');
  const scope = sha(profile.scope);
  const base = profile.baseDir;
  return {
    async list(which:'active'|'pending'|'all'='active', limit = -1): Promise<ArchiveRecord[]> {
      const filter=which==='all'?'':which==='active'?'AND t.archive_id IS NULL ':'AND t.archive_id IS NOT NULL '
      const order = which === 'active' ? 'a.updated_at' : 'COALESCE(t.retired_at,a.updated_at)'
      return withStore(home, db => db.prepare(heads+'WHERE a.scope=? AND a.version>0 AND t.successor IS NULL '+filter+
        'ORDER BY '+order+' DESC,a.rowid DESC LIMIT ?').all(scope,limit).map(r => unpack(r as Head)));
    },
    // intake_keys also retains the old manual key after linking a BOS record.
    // Only the current source and exact number can match a preview.
    async matching(source: CaseInfo['source'], numbers: string[]) {
      const requested = new Set(numbers);
      const matches = new Map<string, ArchiveRecord>();
      if (!requested.size) return matches;
      const keys = Array.from(requested, number => identity({source, number}));
      return withStore(home, db => {
        const rows = db.prepare(heads +
          'JOIN intake_keys k ON k.archive_id=a.id AND k.scope=a.scope ' +
          'WHERE k.scope=? AND k.identity IN (SELECT value FROM json_each(?)) ' +
          'AND a.version>0 AND t.successor IS NULL');
        for (const row of rows.iterate(scope, JSON.stringify(keys))) {
          const record = unpack(row as Head);
          if (record.info.source === source && requested.has(record.info.number)) {
            matches.set(record.info.number, record);
          }
        }
        return matches;
      });
    },
    async inspect(id:string,version:number){
      return withStore(home,db=>candidate(db,scope,id,version))
    },
    async projectNotes(id:string,version:number,edit?:NoteEdit,editRound?:number,refreshOnly=false){
      return withStore(home,db=>transaction(db,()=>{
        const record=select(db,scope,id)
        if(record.version!==version)throw stale()
        return publishMaterials(record,hash=>bytes(db,scope,hash),edit,editRound,readDeliveries(db,scope,id),refreshOnly)
      }))
    },
    async discard(id:string,version:number,expected:string){
      return withStore(home,db=>{
        let moved:{record:ArchiveRecord;to:string}|undefined
        try{
          return transaction(db,()=>{
            const {record,state}=candidate(db,scope,id,version,expected)
            if(record.retiredAt)throw stale()
            if(inside(record.root,home)||inside(home,record.root))throw unsafe()
            const now=new Date()
            if(state.workspace!=='missing'){
              const to=recycle(record,base,expected,now)
              moved={record,to}
            }
            retire(db,scope,record,now.toISOString(),moved?.to)
            return candidate(db,scope,id,version).record
          })
        }catch(e){
          if(moved){
            try{returnFromBin(moved.record,moved.to)}catch{
              throw Error('目录已移入工作台回收站，本地登记未完成。请核对回收站并刷新列表。')
            }
          }
          if((e as NodeJS.ErrnoException).code)throw Error('未能移入工作台回收站，请检查文件占用和目录权限。')
          throw e
        }
      })
    },
    async refile(id:string,version:number,expected:string,name:string,input?:CaseInfo,files?:Record<string,Uint8Array>){
      return withStore(home,async db=>{
        const {record,state}=candidate(db,scope,id,version,expected)
        if(state.workspace!=='missing'&&state.workspace!=='pending')throw stale()
        const data=materials(input??record.info,{files})
        if(identity(data.info)!==identity(record.info)||nameKey(data.info.hospital)!==nameKey(record.info.hospital))
          throw Error('单号或医院已变化，请先核实原档案。')
        carryUnchanged(data,record.info)
        verifyFiles(db,scope,data,record)
        for(const a of flatten(data.info))if(a.sha256&&!data.blobs.has(a.sha256))
          data.blobs.set(a.sha256,bytes(db,scope,a.sha256))
        const root=projectRoot(base,data.info,name)
        available(db,home,root,id)
        await ensureDirectory(path.dirname(root))
        return transaction(db,()=>{
          const current=candidate(db,scope,id,version,expected).record
          available(db,home,root,id)
          const now=new Date().toISOString()
          if(!current.retiredAt)retire(db,scope,current,now)
          const fresh={id:randomUUID(),root,hospital:nameKey(data.info.hospital),version:0,
            fingerprint:data.digest,info:'',info_hash:'',updated_at:now}
          db.prepare('INSERT INTO intake_archives VALUES(?,?,?,?,?,?,?,?,?,?)').run(
            fresh.id,scope,root,pathKey(root),fresh.hospital,0,fresh.fingerprint,'','',now)
          const update=db.prepare('UPDATE intake_keys SET archive_id=? WHERE scope=? AND archive_id=?').run(fresh.id,scope,id)
          if(!update.changes)throw stale()
          db.prepare('UPDATE intake_retired SET successor=? WHERE archive_id=?').run(fresh.id,id)
          const result=save(db,scope,fresh,data,{expectedVersion:0},true)
          return result
        })
      })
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
