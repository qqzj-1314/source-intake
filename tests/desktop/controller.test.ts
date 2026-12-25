import { describe, expect, it, vi } from 'vitest';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';
import { buildDraftRequest, normalizeRoot } from '../../src/shared/workspace/helpers.ts';
import type { ConflictStrategy } from '../../src/shared/workspace/types.ts';

interface MockOptions {
  handlers?: Record<string, (args: any, call: (name: string, args: any) => Promise<any>) => any>;
  stateData?: Record<string, any>;
}

function makeMock(options: MockOptions = {}) {
  const calls: Array<{ name: string; args: any }> = [];
  let promptPrefs = { remember: true, selected: 'general', templates: [] as any[], revision: 'r1' };
  let settings = {
    recent_roots: [] as string[], projects: {} as Record<string, any>, revision: 's1', warnings: [],
  };
  const defaults = {
    profile: 'hisui',
    routes: { csp: 'frontend/csp', js: 'frontend/scripts/dhcnewpro/dhcemc', css: 'frontend/scripts/dhcnewpro/dhcemc/css', cls: 'backend' },
    cls_layout: 'package',
  };
  const call = async (name: string, args: any = {}): Promise<any> => {
    calls.push({ name, args });
    const handler = options.handlers?.[name];
    if (handler) return handler(args, call);
    switch (name) {
      case 'panel_state':
        return options.stateData || { settings, prompt_preferences: promptPrefs, defaults, platform: 'win32' };
      case 'panel_bos_status': return { configured: true, connected: true };
      case 'panel_remote_status': return { configured: true, message: '已找到本机远程拉取配置。' };
      case 'panel_save_prompts': {
        promptPrefs = { remember: args.remember, selected: args.remember ? args.selected : 'general', templates: args.templates, revision: `r${Math.random()}` };
        return { prompt_preferences: promptPrefs };
      }
      case 'panel_save_settings': {
        const key = normalizeRoot(args.root);
        settings = {
          ...settings,
          revision: `s-${Math.random()}`,
          recent_roots: [args.root, ...settings.recent_roots.filter(r => normalizeRoot(r) !== key)],
          projects: {
            ...settings.projects,
            [key]: { root: args.root, project_name: args.project_name || '', profile: args.profile, routes: args.routes, cls_layout: args.cls_layout },
          },
        };
        return { settings, root_exists: true };
      }
      case 'panel_fs_read':
        return { kind: 'text', text: `content of ${args.relative_path || args.path || args.stage_id}`, bytes: 10, encoding: 'utf-8', origin: args.stage_id ? 'staged' : 'local' };
      default:
        throw new Error(`Unhandled mock tool: ${name}`);
    }
  };
  return { call, calls, getPromptPrefs: () => promptPrefs };
}

function rec(overrides: Record<string, unknown> = {}) {
  return { 需求号: 1001, 标题: '需求标题', 描述: '描述内容', 操作时间: '2026-01-01 10:00', 状态: '新建', ...overrides };
}

async function readyController(mock = makeMock()) {
  const c = new WorkspaceController(mock.call);
  await c.init();
  return { c, mock };
}

describe('conflict strategy single source of truth and busy/preview protection', () => {
  it('keeps plan and footer conflict in one state, uses latest on both import paths in both directions', async () => {
    let importArgs: any[] = [];
    const mock = makeMock({
      handlers: {
        panel_preview: async () => ({
          preview_id: '11111111-1111-4111-8111-111111111111', expires_at: '2099-01-01',
          plan: { root_exists: true, summary: { total: 1, ready: 1, exists: 1 }, items: [{ status: 'exists', destination: 'frontend/csp/a.js' }], work_package: { enabled: true, relative_dir: 'reqs/1' } },
        }),
        panel_import: async (args) => {
          importArgs.push(args);
          return { ok: true, status: 'completed', batch_id: 'b1', summary: { written: 1 }, items: [{ final_status: 'written', index: 0 }] };
        },
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\projA');
    c.addPaths(['C:\\a.js']);
    await c.previewImport({ switchToPlan: false });
    expect(c.draft().preview).toBeTruthy();

    // skip -> backup-replace
    c.setConflict('backup-replace');
    expect(c.summary().text).toContain('备份后替换');
    await c.runImport({ switchToPlan: false });
    expect(importArgs.at(-1)).toEqual({ preview_id: '11111111-1111-4111-8111-111111111111', conflict: 'backup-replace' });

    // backup-replace -> skip
    await c.previewImport({ switchToPlan: false });
    c.setConflict('skip');
    expect(c.summary().text).toContain('默认跳过');
    expect(c.summary().text).not.toContain('备份后替换');
    await c.runImport({ switchToPlan: false });
    expect(importArgs.at(-1).conflict).toBe('skip');

    // plan and footer both read/write the exact same draft.conflict
    c.setConflict('backup-replace');
    expect(c.draft().conflict).toBe('backup-replace');
    c.setConflict('skip');
    expect(c.draft().conflict).toBe('skip');
  });

  it('invalidates preview on edits and discards late preview response after clearPanel', async () => {
    let release!: (v: any) => void;
    const gate = new Promise(resolve => { release = resolve; });
    let callCount = 0;
    const mock = makeMock({
      handlers: {
        panel_preview: async () => {
          callCount++;
          if (callCount === 2) await gate;
          return { preview_id: 'p' + callCount, expires_at: '2099', plan: { summary: { total: 1, ready: 1 } } };
        },
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\projA');
    c.addPaths(['C:\\a.js']);
    await c.previewImport({ switchToPlan: false });
    expect(c.draft().preview?.previewId).toBe('p1');
    expect(c.canImport()).toBe(true);

    c.setRequirementField('title', '新标题');
    expect(c.draft().preview).toBeNull();
    expect(c.canImport()).toBe(false);

    const p = c.previewImport({ switchToPlan: false });
    c.clearPanel();
    release({ preview_id: 'late', plan: { summary: { ready: 1 } } });
    await p;
    expect(c.draft().preview).toBeNull();
    expect(c.draft().sources).toHaveLength(0);
  });

  it('blocks project switching and double import while import is running', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let importCalls = 0;
    const mock = makeMock({
      handlers: {
        panel_preview: async () => ({ preview_id: 'p1', expires_at: '2099', plan: { summary: { total: 0, ready: 0 } } }),
        panel_import: async () => { importCalls++; await gate; return { ok: true, status: 'completed', summary: { written: 0 } }; },
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\projA');
    await c.previewImport({ switchToPlan: false });
    expect(c.canImport()).toBe(true);
    const first = c.runImport({ switchToPlan: false });
    expect(c.canImport()).toBe(false);
    await c.runImport({ switchToPlan: false });
    expect(importCalls).toBe(1);
    expect(c.switchProject('C:\\projB')).toBe(false);
    expect(c._state.activeKey).toBeDefined();
    expect(normalizeRoot(c.draft().root)).toBe(normalizeRoot('C:\\projA'));
    release();
    await first;
    expect(c.draft().preview).toBeNull();
    expect(c.draft().importResult?.ok).toBe(true);
    expect(c._state.treeRefreshTick).toBeGreaterThan(0);
  });
});

describe('BOS invalidation, stale responses, multi-link and materials', () => {
  it('immediately invalidates results on input change, blocks stale apply and discards late responses', async () => {
    let release!: (v: any) => void;
    const gate = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const mock = makeMock({
      handlers: {
        panel_bos_query: async () => {
          calls++;
          if (calls === 1) { await gate; return { items: [rec()], total: 1 }; }
          return { items: [rec({ 需求号: 2002, 标题: '第二条' })], total: 1 };
        },
      },
    });
    const { c } = await readyController(mock);
    c.setBosInput('id', '1001');
    const q1 = c.runBosQuery();
    expect(c.draft().bosBusy).toBe(true);
    // Input changes to 2002 before query 1 finishes
    c.setBosInput('id', '2002');
    expect(c.draft().bosResults).toEqual([]);
    expect(c.draft().bosBusy).toBe(false);
    release({ items: [rec()], total: 1 });
    await q1;
    expect(c.draft().bosResults).toEqual([]); // late response discarded

    await c.runBosQuery();
    expect(c.draft().bosResults[0]?.requirement?.id).toBe('2002');
    c.setBosSelection(0);
    c.setBosInput('id', '3003');
    expect(c.draft().bosSelected).toBe(-1);
    await c.applyBos(); // must NOT apply 2002 after input changed to 3003
    expect(c.draft().requirement.id).toBe('');
    expect(mock.calls.some(x => x.name === 'panel_bos_collect')).toBe(false);
  });

  it('applies single BOS requirement, reports attachment failures and truncation hints, and clears materials on manual id edit', async () => {
    const mock = makeMock({
      handlers: {
        panel_bos_query: async () => ({ items: [rec()], total: 1, truncated: true, truncated_items: [true] }),
        panel_bos_collect: async () => ({
          snapshot: { path: 'C:\\tmp\\0000.json', filename: 'bos-1001.json', stage_id: 'st-1' },
          materials: [{ path: 'C:\\tmp\\img.png', filename: 'img.png', source_url: 'https://x/1' }],
          failures: [{ filename: 'missing.zip', message: 'HTTP 404' }],
        }),
      },
    });
    const { c } = await readyController(mock);
    c.setBosInput('id', '1001');
    await c.runBosQuery();
    expect(c.draft().bosResults[0].truncated).toBe(true);
    c.setBosSelection(0);
    await c.applyBos();
    const d = c.draft();
    expect(d.requirement.id).toBe('1001');
    expect(d.requirementOrigin?.id).toBe('1001');
    expect(d.sources.filter(s => s.bosAuto)).toHaveLength(2);
    expect(d.bosMaterialError).toBe(true);
    expect(d.bosMaterialStatus).toContain('missing.zip');
    expect(d.bosMaterialStatus).toContain('truncated=true');

    // Change manual requirement id -> drops BOS auto materials
    c.setRequirementField('id', '1002');
    expect(c.draft().requirementOrigin).toBeNull();
    expect(c.draft().sources.filter(s => s.bosAuto)).toHaveLength(0);
    expect(c.draft().requirement.system).toBe('manual');
  });

  it('handles multi-number association without double counting, material ownership and unlink cleanup', async () => {
    const mock = makeMock({
      handlers: {
        panel_bos_query: async (args) => {
          if (String(args.id) === '1002') return { items: [] };
          return { items: [rec({ 需求号: Number(args.id), 标题: `需求${args.id}` })] };
        },
        panel_bos_collect: async (args) => ({
          snapshot: { path: `C:\\tmp\\${args.record['需求号']}.json`, filename: 'record.json' },
          materials: [{ path: `C:\\tmp\\${args.record['需求号']}.png`, filename: 'screenshot.png' }],
          failures: [],
        }),
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\proj');
    c.setBosInput('id', '1001, 1002, 1001, 1003');
    await c.runBosQuery();
    expect(c.draft().bosMultiMode).toBe(true);
    expect(c.draft().bosResults).toHaveLength(3); // deduped input ids 1001,1002,1003
    expect(c.draft().bosResults[1].missing).toBe(true);
    expect(c.draft().bosStatus).toContain('失败 1 项');

    // Add source first so ownership/material attribution is verifiable
    c.addPaths(['C:\\manual.js']);
    await c.applyBos(); // links 1001 and 1003
    let d = c.draft();
    expect(d.linkedRequirements.map(l => l.requirement.id)).toEqual(['1001', '1003']);
    expect(d.requirement.id).toBe('1001,1003'); // exactly 2 linked IDs, no extra +1
    expect(d.sources.filter(s => s.bosAuto)).toHaveLength(4); // snapshot + material each
    expect(d.sources.some(s => s.path === 'C:\\manual.js')).toBe(true);
    expect(d.linkedRequirements[0].requirement.title).toContain('1001');

    const req = buildDraftRequest(d);
    expect(req.requirement.linked_requirements?.map((x: any) => x.id)).toEqual(['1001', '1003']);
    const bosAttachments = req.sources.filter((s: any) => s.requirement_id);
    expect(bosAttachments.every((s: any) => s.requirement_id === '1001' || s.requirement_id === '1003')).toBe(true);

    // Unlink one requirement removes only its auto materials and updates combined id
    c.removeLinkedRequirement('1001');
    d = c.draft();
    expect(d.linkedRequirements).toHaveLength(1);
    expect(d.requirement.id).toBe('1003');
    expect(d.sources.filter(s => s.bosAuto).every(s => s.bosRequirementId === '1003')).toBe(true);
    expect(d.sources.some(s => s.path === 'C:\\manual.js')).toBe(true);

    // Unlink last requirement switches to manual, keeps prompt
    c.setRequirementField('prompt', '公共补充提示词');
    c.removeLinkedRequirement('1003');
    d = c.draft();
    expect(d.linkedRequirements).toHaveLength(0);
    expect(d.requirement.system).toBe('manual');
    expect(d.requirement.id).toBe('');
    expect(d.requirement.prompt).toBe('公共补充提示词');
    expect(d.sources.filter(s => s.bosAuto)).toHaveLength(0);
  });

  it('reports collect failure on single apply without losing brought-in requirement fields', async () => {
    const mock = makeMock({
      handlers: {
        panel_bos_query: async () => ({ items: [rec()] }),
        panel_bos_collect: async () => { throw new Error('下载超时'); },
      },
    });
    const { c } = await readyController(mock);
    c.setBosInput('id', '1001');
    await c.runBosQuery();
    c.setBosSelection(0);
    await c.applyBos();
    expect(c.draft().requirement.id).toBe('1001');
    expect(c.draft().bosMaterialError).toBe(true);
    expect(c.draft().bosMaterialStatus).toContain('下载超时');
    expect(c.getSnapshot().statusText).toContain('附件收集失败');
  });
});

describe('remote requests, per-item status and batch pull', () => {
  it('requires sent === true strictly and shows unconfigured reason instead of false success', async () => {
    let response: any = { sent: false, configured: false, message: '未找到配置文件 remote-reader.json' };
    const mock = makeMock({
      handlers: { panel_remote_request: async () => response },
    });
    const { c } = await readyController(mock);
    c.setRemoteReqField('remoteReqProject', 'HOSP1');
    c.setRemoteReqField('remoteReqNamespace', 'HIS');
    c.setRemoteReqField('remoteReqPatterns', 'a.cls\nb.csp\na.cls');
    await c.sendRemoteRequest();
    expect(c.draft().remoteReqError).toBe(true);
    expect(c.draft().remoteReqStatus).toContain('发送需求清单失败');
    expect(c.draft().remoteReqStatus).toContain('未找到配置文件');
    expect(c.draft().remoteReqStatus).not.toContain('已发送');

    // Truthy non-true must also fail
    response = { sent: 1, message: '异常返回' };
    await c.sendRemoteRequest();
    expect(c.draft().remoteReqError).toBe(true);

    response = { sent: true, configured: true, count: 2, expires_at: 4102444800 };
    await c.sendRemoteRequest();
    expect(c.draft().remoteReqError).toBe(false);
    expect(c.draft().remoteReqStatus).toContain('已发送 2 行名称');
    expect(c.draft().remoteReqStatus).toContain('有效期至');
  });

  it('supports filter, multi-line match, per-item pulled state and preview, and foreign batch protection', async () => {
    const manifest = {
      configured: true, session: 'a'.repeat(32), project: '院A', environment: 'prod', namespace: 'HIS',
      expires_at: 4102444800,
      files: [
        { id: '1'.repeat(32), name: 'web.Demo.cls', filename: 'web.Demo.cls', size: 120 },
        { id: '2'.repeat(32), name: 'csp/demo.csp', filename: 'demo.csp', size: 2048 },
      ],
    };
    const mock = makeMock({
      handlers: {
        panel_remote_manifest: async () => manifest,
        panel_remote_fetch: async (args) => ({ items: args.ids.map((id: string) => ({ path: `C:\\staged\\${id}.cls`, filename: `local-${id}.cls`, name: manifest.files.find(f => f.id === id)?.name, stage_id: id })) }),
      },
    });
    const { c } = await readyController(mock);
    await c.remoteRefresh();
    expect(c.draft().remoteManifest?.project).toBe('院A');
    c.setRemoteSearch('web.demo');
    expect(filteredCount(c)).toBe(1);
    c.remoteSelectFiltered();
    expect(c.draft().remoteSelected).toHaveLength(1);
    c.setRemoteMatchInput('demo.csp');
    c.remoteMatch();
    expect(c.draft().remoteSelected).toHaveLength(2);
    c.remoteClearSelection();
    expect(c.draft().remoteSelected).toHaveLength(0);

    // Unpulled item preview shows hint without switching tab
    c.viewRemoteFile('1'.repeat(32));
    expect(c.draft().remoteStatus).toContain('尚未拉取');
    expect(c.getSnapshot().tabs.active).not.toBe('code-preview');

    c.setRemoteSelection(['1'.repeat(32)]);
    await c.remotePull();
    const d = c.draft();
    expect(d.sources.filter(s => s.remoteSession === manifest.session)).toHaveLength(1);
    expect(d.sources[0].filename).toContain('local-');
    c.viewRemoteFile('1'.repeat(32));
    expect(c.getSnapshot().tabs.active).toBe('code-preview');
    await new Promise(r => setTimeout(r, 10));
    expect(c.getSnapshot().codeContent.text).toContain('1'.repeat(32));

    c.showBatchPreview();
    expect(c.draft().codeView.items).toHaveLength(1);
  });
});

function filteredCount(c: WorkspaceController) {
  const d = c.draft();
  const q = d.remoteSearch.trim().toLowerCase();
  return (d.remoteManifest?.files || []).filter(f => f.name.toLowerCase().includes(q)).length;
}

describe('code preview path/version identity, late response discard and failure clearing', () => {
  it('distinguishes A/index.js from B/index.js, shows full path, discards late response and clears on failure', async () => {
    const releases: Array<() => void> = [];
    let fsCalls = 0;
    const mock = makeMock({
      handlers: {
        panel_fs_read: async (args) => {
          fsCalls++;
          const rel = args.relative_path as string;
          if (rel === 'slow/index.js') {
            await new Promise<void>(resolve => releases.push(resolve));
            return { kind: 'text', text: 'SLOW OLD CONTENT', bytes: 16, encoding: 'utf-8', origin: 'local' };
          }
          if (rel === 'missing/index.js') throw new Error('文件不存在');
          return { kind: 'text', text: `NEW CONTENT ${rel}`, bytes: 10, encoding: 'utf-8', origin: 'local' };
        },
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\proj');
    c.previewTreeFile({ name: 'index.js', relative_path: 'A/index.js' });
    await vi.waitFor(() => expect(c.getSnapshot().codeContent.text).toContain('A/index.js'));
    const firstKey = c.getSnapshot().codeContent.key;
    expect(c.getSnapshot().codeContent.fullPath).toBe('A/index.js');

    c.previewTreeFile({ name: 'index.js', relative_path: 'B/index.js' });
    await vi.waitFor(() => expect(c.getSnapshot().codeContent.text).toContain('B/index.js'));
    expect(c.getSnapshot().codeContent.key).not.toBe(firstKey);
    expect(c.getSnapshot().codeContent.label).toBe('B/index.js');

    // Slow first request resolves after newer request already loaded -> must be ignored
    const slowPromise = (c.previewTreeFile({ name: 'index.js', relative_path: 'slow/index.js' }), Promise.resolve());
    void slowPromise;
    c.previewTreeFile({ name: 'index.js', relative_path: 'C/index.js' });
    await vi.waitFor(() => expect(c.getSnapshot().codeContent.text).toContain('C/index.js'));
    for (const r of releases) r();
    await new Promise(r => setTimeout(r, 20));
    expect(c.getSnapshot().codeContent.text).toContain('C/index.js');
    expect(c.getSnapshot().codeContent.text).not.toContain('SLOW OLD');

    // Failure clears previous file content
    c.previewTreeFile({ name: 'index.js', relative_path: 'missing/index.js' });
    await vi.waitFor(() => expect(c.getSnapshot().codeContent.error).toContain('文件不存在'));
    expect(c.getSnapshot().codeContent.text).toBe('');
    expect(c.getSnapshot().codeContent.dataUrl).toBe('');
  });
});

describe('per-project draft isolation A→B→A, tab switching and clear screen', () => {
  it('isolates paste, remote request fields, sources, BOS inputs per project and keeps across tab switches; clear only cleans active project', async () => {
    const mock = makeMock();
    const { c } = await readyController(mock);
    c.switchProject('C:\\projA');
    const keyA = c._state.activeKey;
    c.setPasteField('pasteText', 'A 的粘贴草稿');
    c.setPasteField('pasteFilename', 'a.js');
    c.appendPaste(); // appends and clears pasteText
    c.setPasteField('pasteText', 'A 未提交粘贴草稿');
    c.setPasteField('pasteFilename', 'a.js');
    c.addText('const a = 1;', 'a.js');
    c.setRemoteReqField('remoteReqProject', '医院A');
    c.setRemoteReqField('remoteReqPatterns', 'A*.cls');
    c.setBosInput('id', '111');
    c.activateTab('paste');
    c.closeTab('paste');
    expect(c.draft().pasteText).toBe('A 未提交粘贴草稿');

    c.switchProject('C:\\projB');
    c.setPasteField('pasteText', 'B 的草稿');
    c.setRemoteReqField('remoteReqProject', '医院B');
    c.addPaths(['D:\\b.js']);
    c.setBosInput('id', '222');
    expect(c.draft().sources).toHaveLength(1);

    c.switchProject('C:\\projA');
    expect(c._state.activeKey).toBe(keyA);
    expect(c.draft().pasteText).toBe('A 未提交粘贴草稿');
    expect(c.draft().pasteFilename).toBe('a.js');
    expect(c.draft().sources.some(s => s.filename === 'a.js')).toBe(true);
    expect(c.draft().sources).toHaveLength(2); // A's two pasted texts, NOT D:\b.js
    expect(c.draft().sources.every(s => s.path !== 'D:\\b.js')).toBe(true);
    expect(c.draft().remoteReqProject).toBe('医院A');
    expect(c.draft().remoteReqPatterns).toBe('A*.cls');
    expect(c.draft().bosInputs.id).toBe('111');

    // Clear A cleans A completely and preserves project root
    c.clearPanel();
    expect(c.draft().pasteText).toBe('');
    expect(c.draft().sources).toHaveLength(0);
    expect(c.draft().remoteReqProject).toBe('');
    expect(c.draft().bosInputs.id).toBe('');
    expect(c.draft().root).toBe('C:\\projA');
    expect(c.draft().conflict).toBe('skip');

    // B untouched
    c.switchProject('C:\\projB');
    expect(c.draft().pasteText).toBe('B 的草稿');
    expect(c.draft().remoteReqProject).toBe('医院B');
    expect(c.draft().sources[0].path).toBe('D:\\b.js');
  });
});

describe('prompt template memory switch, CRUD, history regeneration and Orca duplicate prevention', () => {
  it('allows temporary template switch when remember=false without persisting and uses it next session only if saved', async () => {
    const mock = makeMock();
    const { c } = await readyController(mock);
    c.setRequirementField('id', 'REQ-9');
    c.generateHistoryPrompt({ id: 'REQ-9', title: '标题', directory: 'C:\\p\\req9', orca_ticket: 't-1' });
    expect(c.getSnapshot().tabs.active).toBe('prompts');

    await c.setPromptRemember(false);
    expect(c.getSnapshot().promptPreferences.remember).toBe(false);
    const savesBefore = mock.calls.filter(x => x.name === 'panel_save_prompts').length;

    await c.selectPromptTemplate('qoder');
    expect(c.getSnapshot().selectedTemplateId).toBe('qoder');
    expect(c.draft().promptText).toContain('Qoder');
    expect(mock.calls.filter(x => x.name === 'panel_save_prompts').length).toBe(savesBefore);

    // Switch to another template also stays in session
    await c.selectPromptTemplate('analysis');
    expect(c.getSnapshot().selectedTemplateId).toBe('analysis');
    expect(c.draft().promptText).toContain('仅分析');
  });

  it('persists templates CRUD with revision, updates session selection and deletes cleanly', async () => {
    const mock = makeMock();
    const { c } = await readyController(mock);
    c.generateHistoryPrompt({ id: 'R1', title: 'T', directory: 'C:\\d' });
    const id = await c.savePromptTemplate({ name: '我的模板', body: '请处理 {{requirement_id}} 需求' });
    expect(id.startsWith('custom-')).toBe(true);
    expect(c.getSnapshot().selectedTemplateId).toBe(id);
    expect(c.draft().promptText).toBe('请处理 R1 需求');

    await expect(c.savePromptTemplate({ name: '我的模板', body: 'x' })).rejects.toThrow('模板名称已使用');
    await c.savePromptTemplate({ id, name: '我的模板改', body: '新版正文 {{requirement_title}}' });
    expect(c.draft().promptText).toBe('新版正文 T');

    await c.deletePromptTemplate(id);
    expect(c.getSnapshot().promptPreferences.templates).toHaveLength(0);
    expect(c.getSnapshot().selectedTemplateId).toBe('general');
  });

  it('sends to Orca at most once per ticket across pending, sent and unknown states', async () => {
    let calls = 0;
    let behavior: 'ok' | 'error' = 'ok';
    const mock = makeMock({
      handlers: {
        panel_send_orca: async () => {
          calls++;
          if (behavior === 'error') throw new Error('MCP 连接中断');
          return { status: 'sent', session_id: 'sess-123', added: false };
        },
      },
    });
    const { c } = await readyController(mock);
    c.generateHistoryPrompt({ id: 'R1', title: 'T', directory: 'C:\\d', orca_ticket: '11111111-1111-4111-8111-111111111111' });
    expect(c.orcaView().disabled).toBe(false);

    const p1 = c.sendOrca();
    expect(c.orcaView().disabled).toBe(true); // pending blocks double click
    await c.sendOrca();
    await p1;
    expect(calls).toBe(1);
    expect(c.orcaView().buttonText).toBe('已发送到 Orca');
    await c.sendOrca();
    expect(calls).toBe(1);

    // Unknown outcome blocks blind resend
    c.generateHistoryPrompt({ id: 'R2', title: 'T2', directory: 'C:\\d2', orca_ticket: '22222222-2222-4222-8222-222222222222' });
    behavior = 'error';
    await c.sendOrca();
    expect(c.orcaView().buttonText).toBe('请先核对 Orca');
    expect(c.orcaView().disabled).toBe(true);
    expect(c.orcaView().statusText).toContain('避免重复派工');
    await c.sendOrca();
    expect(calls).toBe(2); // only R2's one failed attempt added
  });

  it('blocks Orca send when target root mismatches current project root', async () => {
    const mock = makeMock();
    const { c } = await readyController(mock);
    c.generateHistoryPrompt({ id: 'R1', title: 'T', directory: 'C:\\B\\d', orca_ticket: '33333333-3333-4333-8333-333333333333' }, 'C:\\B');
    expect(c.orcaView().disabled).toBe(false);
    c.setRootInput('C:\\A');
    c.commitTypedRoot();
    expect(c.orcaView().disabled).toBe(true);
    expect(c.orcaView().statusText).toContain('项目目录已变化');
  });
});

describe('attachments, paste images, history search and settings conflict retry', () => {
  it('handles attachment failure feedback and image paste partial failures without losing code draft', async () => {
    const mock = makeMock({
      handlers: {
        panel_choose_files: async () => { throw new Error('选择器不可用'); },
        panel_add_image: async (args) => {
          if (args.mime_type === 'image/webp') throw new Error('不支持的格式');
          return { path: 'C:\\tmp\\shot.png' };
        },
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\A');
    await c.collectAttachments('files');
    expect(c.getSnapshot().statusError).toBe(true);
    expect(c.getSnapshot().statusText).toContain('附件收集失败：选择器不可用');

    c.setPasteField('pasteText', '代码草稿');
    await c.pasteImageFiles([
      { type: 'image/png', size: 100, readDataUrl: async () => 'data:image/png;base64,AAAA' },
      { type: 'image/webp', size: 100, readDataUrl: async () => 'data:image/webp;base64,BBBB' },
    ]);
    expect(c.draft().sources.filter(s => s.role === 'attachment')).toHaveLength(1);
    expect(c.getSnapshot().statusText).toContain('1 张未添加');
    expect(c.getSnapshot().statusText).toContain('不支持的格式');
    expect(c.draft().pasteText).toBe('代码草稿');
  });

  it('searches history with root/query consistency and generates prompt target', async () => {
    const mock = makeMock({
      handlers: {
        panel_list_requirements: async () => ({ items: [{ id: 'BOS-77', title: '历史需求', directory: 'C:\\p\\77', warnings: ['缺少说明'] }], project_root: 'C:\\p', matches: 1, warnings: [] }),
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:\\p');
    c.setHistoryQuery('77');
    await c.searchHistory();
    expect(c.draft().historyResponse?.items?.[0].id).toBe('BOS-77');
    c.generateHistoryPrompt(c.draft().historyResponse!.items![0], 'C:\\p');
    expect(c.getSnapshot().tabs.active).toBe('prompts');
    expect(draftTarget(c)).toBe('C:\\p\\77');
  });

  it('rejects same-project outdated save without blind retry overwrite and reloads latest settings', async () => {
    let saveCalls = 0;
    let stateCalls = 0;
    let otherSaved = false;
    const root = 'D:/demo';
    const c = new WorkspaceController(async (name) => {
      if (name === 'panel_state') {
        stateCalls++;
        return { settings: { recent_roots: [root], projects: { demo: { root, project_name: otherSaved ? 'OTHER' : 'ORIGINAL', profile: 'flat', routes: {} } }, revision: otherSaved ? 'v2' : 'v1' } };
      }
      if (name === 'panel_save_settings') {
        saveCalls++;
        return { isError: true, content: [{ type: 'text', text: '项目设置已在其他进程修改，请重新加载后再保存。' }] };
      }
      if (name === 'panel_bos_status') return { configured: false };
      if (name === 'panel_remote_status') return { configured: false };
      return {};
    });
    await c.init();
    otherSaved = true;
    c.setProjectName('mine');
    const saved = await c.saveSettings();
    expect(saved).toBe(false);
    expect(saveCalls).toBe(1);
    expect(stateCalls).toBeGreaterThanOrEqual(2);
    expect((c.getSnapshot().settings?.projects as any).demo?.project_name).toBe('OTHER');
    expect(c.getSnapshot().statusError).toBe(true);
  });
});

function draftTarget(c: WorkspaceController) {
  return c.draft().promptTarget?.requirement_dir;
}

describe('late remote manifest and image preview responses are discarded after clear/switch', () => {
  it('discards late remote manifest response after clearPanel without repopulating manifest', async () => {
    let release!: (v: any) => void;
    const gate = new Promise(resolve => { release = resolve; });
    const mock = makeMock({
      handlers: { panel_remote_manifest: async () => gate },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:/proj');
    const pending = c.remoteRefresh();
    expect(c.getSnapshot().busy).toBe(true);
    c.clearPanel();
    release({ configured: true, session: 'b'.repeat(32), project: '旧清单', expires_at: 4102444800, files: [] });
    await pending;
    expect(c.draft().remoteManifest).toBeNull();
    expect(c.getSnapshot().busy).toBe(false);
  });

  it('discards late image preview response and shows error for broken image without keeping old dataUrl', async () => {
    let release!: (v: any) => void;
    const mock = makeMock({
      handlers: {
        panel_image_preview: async (args) => {
          if (String(args.path).endsWith('slow.png')) await new Promise(r => { release = r as any; });
          if (String(args.path).endsWith('bad.png')) return { isError: true, content: [{ type: 'text', text: '图片已损坏' }] };
          return { data_url: 'data:image/png;base64,FAST' };
        },
      },
    });
    const { c } = await readyController(mock);
    c.switchProject('C:/proj');
    c.addPaths(['C:/tmp/slow.png']);
    c.addPaths(['C:/tmp/fast.png']);
    c.addPaths(['C:/tmp/bad.png']);
    const [s, f, b] = c.draft().sources;
    const slowP = c.openImagePreview(s.id);
    await c.openImagePreview(f.id);
    expect(c.getSnapshot().imagePreview?.dataUrl).toContain('FAST');
    release({ data_url: 'data:image/png;base64,SLOW' });
    await slowP;
    expect(c.getSnapshot().imagePreview?.dataUrl).toContain('FAST');

    await c.openImagePreview(b.id);
    expect(c.getSnapshot().imagePreview?.error).toContain('图片已损坏');
    expect(c.getSnapshot().imagePreview?.dataUrl).toBe('');
  });
});
