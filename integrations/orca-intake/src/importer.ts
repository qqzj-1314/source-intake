import { randomBytes } from 'node:crypto';
import { mkdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { createEngine, EngineRequest } from './engine';
import { readLocalFiles } from './locator-source.ts';
import {
  batchBase, batchId, directory, inspect, required, rootIdentity, sha, slot, snapshot, snapshots, stage, stageDir, target,
} from './importer-files.ts';
import { advance, complete, loadIntent, undoPath, verifyEvidence, type RecordState } from './importer-ledger.ts';
import type { Applied, Guard, Importer, Prepared, RawSource, StageFile } from './prepare-types';

const changed = () => Error('预览后来源、目标、工作区或导入计划发生变化，请重新核对。');
const unresolved = () => Error('无法确认本次导入或撤销的完整结果，请人工核对批次和文件，勿重复写入。');
const blocked = (item: StageFile) => item.state === 'conflict' || item.state === 'unknown';
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

async function checkLocal(items: StageFile[]) {
  const groups = new Map<string, StageFile[]>();
  for (const item of items) {
    if (!path.isAbsolute(item.origin)) continue;
    const group = path.dirname(item.origin);
    const list = groups.get(group) ?? [];
    list.push(item);
    groups.set(group, list);
  }
  for (const group of groups.values()) {
    const files = await readLocalFiles(group.map(item => item.origin));
    if (files.length !== group.length || files.some((f, i) => f.sha256 !== group[i].sha256)) throw changed();
  }
}

function failed(r: RecordState, issue: string, status: 'blocked' | 'partial' = 'partial'): Applied {
  const { root, operation, items } = r.preview;
  return { root, operation, status, issue, items: copy(items) };
}

export function createImporter(home: string, engine: ReturnType<typeof createEngine>): Importer {
  async function preview(root: string, operation: string, files: RawSource[]): Promise<Prepared> {
    const folder = stageDir(home, operation);
    const frozen = snapshots(files);
    const rootId = await rootIdentity(home, root);
    const items = frozen.map(f => f.item);
    const sources = items.map((item, i) => ({
      path: path.join(folder, slot(i)), role: 'source', filename: path.posix.basename(item.file),
      ...(item.working ? { remote_utf8: true } : {}),
      // A class whose declaration failed validation gets a safe placeholder
      // for read-only planning only. No blocked plan may reach engine.apply.
      destination: item.target ?? 'backend/' + path.posix.basename(item.file),
    }));
    for (const source of sources) await inspect(path.join(root, source.destination), true);
    await stage(folder, frozen);
    // Python canonicalizes case on Windows. Keep the archive's spelling in
    // receipts for the caller and bind the engine to its canonical identity.
    const request: EngineRequest = { root: await realpath(root), profile: 'hisui', project_name: 'orca-' + operation, sources };
    if (path.relative(root, request.root) || await rootIdentity(home, root) !== rootId) throw changed();
    const plan = await engine.plan(request);
    if (plan.root !== request.root || plan.project_name !== request.project_name || plan.profile !== 'hisui' ||
        plan.work_package?.enabled !== false || plan.items.length !== items.length) throw changed();
    const labels: Record<string, string> = { 'utf-8': 'UTF-8', 'utf-8-sig': 'UTF-8 BOM', gb18030: 'GB18030' };
    for (const [i, item] of items.entries()) {
      const p = plan.items[i], source = sources[i], work = item.working ?? item;
      if (p.index !== i || p.source_path !== source.path || p.role !== 'source' ||
          p.size !== work.bytes || p.original_sha256 !== item.sha256 || p.imported_sha256 !== work.sha256 ||
          (item.working && (p.encoding !== 'utf-8' || p.bom !== false)) ||
          p.destination !== source.destination || p.target_path !== path.join(plan.root, source.destination)) throw changed();
      const encoding = labels[p.encoding ?? ''];
      if (!encoding || item.state === 'unknown') {
        Object.assign(item, { state: 'unknown', encoding: '未知', issue: '编码无法确认，仅可只读核对原件。' });
        continue;
      }
      if (!item.working) item.encoding = encoding;
      if (blocked(item)) continue;
      if (p.status === 'ready' && p.target_sha256 === null) continue;
      if (p.status === 'same' && p.target_sha256 === work.sha256) item.state = 'identical';
      else {
        item.state = 'conflict';
        item.issue = p.status === 'exists' ? '目标已存在且内容不同，保留原有文件。' : '多个来源指向同一目标或路径无效。';
      }
    }
    const input = { root, operation, items, request, plan };
    const prepared = { ...input, digest: sha(JSON.stringify(input)) };
    await advance(home, { preview: prepared, rootId, phase: 'preview' });
    return prepared;
  }

  async function intent(prepared: Prepared) {
    const supplied = copy(prepared);
    const state = await loadIntent(home, supplied.operation);
    if (!isDeepStrictEqual(supplied, state.preview)) throw changed();
    return state;
  }

  async function checkRoot(r: RecordState) {
    if (await rootIdentity(home, r.preview.root) !== r.rootId) throw changed();
  }

  async function evidence(r: RecordState, id?: string) {
    await checkRoot(r);
    const proof = await verifyEvidence(r, id);
    const phase = r.undo ? 'reverted' : 'applied';
    const next = { ...r, phase, proof } as RecordState;
    if (r.phase !== phase) await advance(home, next, r);
    return complete(next);
  }

  async function reconcile(prepared: Prepared): Promise<Applied | undefined> {
    const state = await intent(prepared);
    if (state.phase === 'preview') return;
    try { return await evidence(state); }
    catch { return failed(state, unresolved().message); }
  }

  async function apply(prepared: Prepared, guard: Guard): Promise<Applied> {
    const state = await intent(prepared);
    if (state.phase !== 'preview') throw unresolved();
    const { root, operation, items, request, plan } = state.preview;
    if (items.some(blocked)) return failed(state, '存在冲突或未知编码，整批未写入。', 'blocked');
    await guard();
    await checkLocal(items);
    await checkRoot(state);
    const folder = stageDir(home, operation);
    for (const [i, item] of items.entries()) {
      if ((await required(path.join(folder, slot(i)), item.bytes)).sha256 !== item.sha256 ||
          ((await inspect(target(root, item), true))?.sha256 ?? null) !== plan.items[i].target_sha256) throw changed();
    }
    const running: RecordState = { ...state, phase: 'applying' };
    await advance(home, running, state);
    // createEngine re-plans, checks all fields, passes --expected-plan to the
    // Python writer and always uses --conflict skip. Never retry after a crash.
    const result = await engine.apply(request, plan);
    if (result.status !== 'completed' || result.root !== plan.root || !result.batch_id || !batchId.test(result.batch_id) ||
        result.batch_dir !== path.join(batchBase(plan.root), result.batch_id)) throw unresolved();
    return evidence(running, result.batch_id);
  }

  async function receipt(value: Applied) {
    const supplied = copy(value);
    const state = await loadIntent(home, supplied.operation);
    if (!state.proof || !['applied', 'reverted'].includes(state.phase)) throw unresolved();
    // A previous applied receipt still identifies its own originals after undo.
    const expected = complete(supplied.status === 'applied' ? { ...state, phase: 'applied' } : state);
    if (!isDeepStrictEqual(supplied, expected)) throw changed();
    await checkRoot(state);
    return state;
  }

  async function revert(value: Applied, guard: Guard): Promise<Applied> {
    const state = await receipt(value);
    if (state.phase === 'reverted') return complete(state);
    const { root, items } = state.preview;
    await guard();
    await checkRoot(state);
    try { await verifyEvidence(state); }
    catch { throw Error('清单、原件或工作副本已变化，无法安全撤销，请先人工核对。'); }
    const reverting: RecordState = { ...state, phase: 'reverting', undo: 'reverted-' + randomBytes(16).toString('hex') };
    await advance(home, reverting, state);
    // Retain the displaced files beside the engine manifest, on the same
    // volume. Existing identical files were never created by this operation.
    try {
      const folder = path.dirname(undoPath(reverting, 0));
      await directory(path.dirname(folder));
      await mkdir(folder, { mode: 0o700 });
      for (const [i, item] of items.entries()) {
        if (item.state !== 'ready') continue;
        const from = target(root, item), to = undoPath(reverting, i);
        if (await inspect(to, true)) throw changed();
        const upgrade = state.utf8Upgrade?.[i];
        const work = upgrade ?? item.working ?? item;
        const current = await required(from, work.bytes);
        if (current.sha256 !== work.sha256 || current.stamp !== (upgrade?.stamp ?? state.proof!.stamps[i])) throw changed();
        await rename(from, to);
      }
      return await evidence(reverting);
    } catch { return failed(reverting, unresolved().message); }
  }

  async function read(value: Applied, file: string, original: boolean) {
    const state = await receipt(value);
    const { root, operation, items } = state.preview;
    const i = items.findIndex(item => item.file === file);
    if (i < 0) throw Error('所选文件不在本批清单内。');
    if (!original) {
      if (state.phase === 'reverted' && items[i].state === 'ready') throw Error('工作副本已撤销。');
      return (await required(target(root, items[i]))).data;
    }
    // No mutable destination or user-supplied manifest path is an original.
    // A lost staging slot can be recovered from Python's verified snapshot.
    for (const stored of [path.join(stageDir(home, operation), slot(i)),
      path.join(batchBase(root), state.proof!.batchId, snapshot(i))]) {
      const bytes = await required(stored, items[i].bytes).catch(() => undefined);
      if (bytes?.sha256 === items[i].sha256) return bytes.data;
    }
    throw Error('归档原件与引擎快照均无法核实。');
  }
  return {
    preview, apply, reconcile, revert,
    original: (value, file) => read(value, file, true),
    current: (value, file) => read(value, file, false),
  };
}
