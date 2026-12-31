import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openState } from './local.ts';
import { decodeFullSource } from './locator-source.ts';
import { batchBase, batchId, directory, inspect, required, sha, slot, snapshot, stageDir, target } from './importer-files.ts';
import type { Applied, Prepared } from './prepare-types';
import type { EnginePlan, EngineRequest } from './engine';

export type Preview = Prepared & { request: EngineRequest; plan: EnginePlan };
export type Evidence = { batchId: string; manifestHash: string; stamps: string[] };
export type RecordState = {
  preview: Preview;
  rootId: string;
  phase: 'preview' | 'applying' | 'applied' | 'reverting' | 'reverted';
  proof?: Evidence;
  // An explicit, in-place repair of a pre-0.5.2 hospital copy. Keep the
  // original import plan, manifest and identity proof intact for old receipts.
  utf8Upgrade?: Record<number, { stamp: string; sha256: string; bytes: number }>;
  undo?: string;
};
const damaged = () => Error('导入凭据或文件发生变化，无法确认本批归属，请先人工核对。');
const stale = () => Error('本批已处理或记录发生变化，请刷新后对账，不能重复写入。');
export const complete = (r: RecordState): Applied => {
  if (!r.proof) throw damaged();
  const reverted = r.phase === 'reverted';
  const { root, operation, items } = r.preview;
  return {
    root, operation, batchId: r.proof.batchId, status: reverted ? 'reverted' : 'applied',
    items: items.map(item => item.state === 'ready'
      ? { ...item, state: reverted ? 'reverted' : 'written' } : { ...item }),
  };
};

async function dbFor(home: string) {
  const db = await openState(home);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS prep_imports (op TEXT PRIMARY KEY, body TEXT NOT NULL, checksum TEXT NOT NULL) STRICT');
    return db;
  } catch (e) { db.close(); throw e; }
}

// Compare and swap one intent before each external effect. The worker also
// serializes its case, but an interrupted operation must never be replayed.
export async function advance(home: string, next: RecordState, old?: RecordState) {
  const op = next.preview.operation;
  const body = JSON.stringify(next);
  const sum = sha(body);
  const db = await dbFor(home);
  try {
    if (!old) {
      db.prepare('INSERT OR IGNORE INTO prep_imports VALUES (?,?,?)').run(op, body, sum);
    } else {
      const written = db.prepare('UPDATE prep_imports SET body=?,checksum=? WHERE op=? AND checksum=?')
        .run(body, sum, op, sha(JSON.stringify(old)));
      if (written.changes !== 1) throw stale();
    }
    const current = db.prepare('SELECT body,checksum FROM prep_imports WHERE op=?').get(op);
    if (current?.checksum !== sum || current.body !== body) throw stale();
  } finally { db.close(); }
}

export async function loadIntent(home: string, operation: string) {
  stageDir(home, operation);
  const db = await dbFor(home);
  try {
    const row = db.prepare('SELECT body,checksum FROM prep_imports WHERE op=?').get(operation);
    if (!row || typeof row.body !== 'string' || sha(row.body) !== row.checksum) throw damaged();
    const result = JSON.parse(row.body) as RecordState;
    if (result.preview?.operation !== operation ||
        (result.proof && !batchId.test(result.proof.batchId)) ||
        (result.undo && !/^reverted-[a-f0-9]{32}$/.test(result.undo))) throw damaged();
    return result;
  } finally { db.close(); }
}

type Manifest = {
  tool: string; tool_version: string; version: number; batch_id: string;
  status: string; stage: string; conflict_policy: string; project: { root: string; name: string };
  profile: string; work_package?: unknown; requirement: unknown;
  items: {
    index: number; role: string; source: { path: string; snapshot: string }; destination: string;
    status: string; original_sha256: string; imported_sha256: string; target_sha256_before: string | null;
    encoding: string; bom: boolean; line_endings: string; size: number; backup: unknown;
  }[];
};

async function manifest(root: string, id: string) {
  if (!batchId.test(id)) throw damaged();
  const folder = path.join(batchBase(root), id);
  const file = await required(path.join(folder, 'manifest.json'), 2 * 1024 * 1024);
  const record = JSON.parse(file.data.toString('utf8')) as Manifest;
  return { folder, record, hash: file.sha256, id };
}

// An IPC reply can be lost after Python has committed its manifest. Only
// recover a unique match for this private operation, never a matching basename.
async function locate(preview: Preview) {
  const base = batchBase(preview.root);
  if (!await directory(base, true)) throw damaged();
  let found: Awaited<ReturnType<typeof manifest>> | undefined;
  const ids = (await readdir(base)).filter(id => batchId.test(id));
  if (ids.length > 1000) throw damaged();
  for (const id of ids) {
    const current = await manifest(preview.root, id);
    if (current.record.project?.name !== preview.request.project_name &&
        current.record.items?.[0]?.source?.path !== preview.plan.items[0].source_path) continue;
    if (found) throw damaged();
    found = current;
  }
  if (!found) throw damaged();
  return found;
}

export function undoPath(r: RecordState, index: number) {
  if (!r.proof || !r.undo || !/^reverted-[a-f0-9]{32}$/.test(r.undo)) throw damaged();
  return path.join(batchBase(r.preview.root), r.proof.batchId, r.undo, slot(index));
}

export async function verifyEvidence(r: RecordState, returnedId?: string) {
  const { preview: p, proof } = r;
  const { root, plan, request } = p;
  const { record: m, folder, hash, id } = proof || returnedId
    ? await manifest(root, proof?.batchId ?? returnedId!) : await locate(p);
  if ((proof && hash !== proof.manifestHash) || m.version !== 1 || m.tool !== 'source-intake' ||
      m.tool_version !== plan.version || m.batch_id !== id || m.status !== 'completed' || m.stage !== 'done' ||
      m.project?.root !== plan.root || m.project.name !== request.project_name || m.conflict_policy !== 'skip' ||
      m.profile !== 'hisui' || m.work_package || !isDeepStrictEqual(m.requirement, plan.requirement) ||
      !Array.isArray(m.items) || m.items.length !== p.items.length) throw damaged();
  const stamps: string[] = [];
  for (const [i, item] of p.items.entries()) {
    const actual = m.items[i], expected = plan.items[i];
    const work = item.working ?? item;
    const created = item.state === 'ready';
    const expectedSnapshot = snapshot(i);
    if (actual.index !== i || actual.role !== 'source' || actual.source?.path !== expected.source_path ||
        actual.destination !== item.target || actual.original_sha256 !== item.sha256 ||
        actual.imported_sha256 !== work.sha256 || actual.target_sha256_before !== expected.target_sha256 ||
        actual.status !== (created ? 'written' : 'skipped-same') || actual.source.snapshot !== expectedSnapshot ||
        actual.size !== work.bytes || actual.backup || actual.encoding !== expected.encoding ||
        actual.bom !== expected.bom || actual.line_endings !== expected.line_endings) throw damaged();
    const original = await required(path.join(folder, expectedSnapshot), item.bytes);
    if (original.sha256 !== item.sha256) throw damaged();
    const destination = target(root, item);
    const moved = created && !!r.undo;
    if (moved && await inspect(destination, true)) throw damaged();
    const upgrade = r.utf8Upgrade?.[i];
    if (upgrade) {
      if (!proof || !created || item.working || !item.origin.startsWith('院端 · ') || item.encoding !== 'GB18030' ||
          upgrade.stamp.split('/').slice(0, 3).join('/') !== proof.stamps[i].split('/').slice(0, 3).join('/')) throw damaged();
      const source = decodeFullSource(item.file, original.data);
      if (source.encoding !== item.encoding || sha(source.text) !== upgrade.sha256 ||
          Buffer.byteLength(source.text) !== upgrade.bytes) throw damaged();
    }
    const copy = upgrade ?? work;
    const current = await required(moved ? undoPath(r, i) : destination, copy.bytes);
    if (current.sha256 !== copy.sha256 || (proof && (upgrade?.stamp ?? proof.stamps[i]) !== current.stamp)) throw damaged();
    stamps.push(upgrade ? proof!.stamps[i] : current.stamp);
  }
  return { batchId: id, manifestHash: hash, stamps };
}
