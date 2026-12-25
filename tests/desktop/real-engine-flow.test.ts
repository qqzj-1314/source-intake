import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { startDesktopBackend, type DesktopBackend, type NativeBridge } from '../../src/main/backend';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';

const pluginDir = resolve(process.cwd(), 'plugin');
const engineBinDir = resolve(process.cwd(), 'build/engine-bin');
const exeSuffix = process.platform === 'win32' ? '.exe' : '';

function fakeNative(): NativeBridge {
  return {
    clipboard: async () => ({ ok: true, kind: 'empty' }),
    screenshot: async () => ({ ok: true, note: 'empty' }),
    chooseDirectory: async () => ({ ok: true, canceled: true, path: null }),
    chooseFiles: async () => ({ ok: true, canceled: true, paths: [] }),
  };
}

async function findBackupContent(dir: string, needle: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await findBackupContent(full, needle)) return true;
    } else if (entry.isFile()) {
      const text = await readFile(full, 'utf8').catch(() => '');
      if (text === needle) return true;
    }
  }
  return false;
}

describe('desktop controller + real backend + bundled exes (Python-free closed loop)', () => {
  let backend: DesktopBackend | undefined;
  let tempDir: string | undefined;
  let controllerRef: WorkspaceController | undefined;

  afterEach(async () => {
    await controllerRef?.flushBackgroundTasks();
    await backend?.close();
    backend = undefined;
    if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    controllerRef = undefined;
    tempDir = undefined;
  });

  it('runs same-name preview, skip vs backup-replace on disk, tree refresh, history prompt and create-empty with real exes', async () => {
    for (const name of ['source_intake', 'requirement_context', 'requirement_index', 'requirement_handoff']) {
      expect(existsSync(join(engineBinDir, name + exeSuffix)), `missing ${name}`).toBe(true);
    }
    tempDir = await mkdtemp(join(tmpdir(), 'si-real-flow-'));
    const settingsDir = join(tempDir, 'prefs');
    const projectRoot = join(tempDir, 'project');
    const sourceDir = join(tempDir, 'incoming');
    await mkdir(join(projectRoot, 'a'), { recursive: true });
    await mkdir(join(projectRoot, 'b'), { recursive: true });
    await writeFile(join(projectRoot, 'a/index.js'), 'export const fromA = 1;\n');
    await writeFile(join(projectRoot, 'b/index.js'), 'export const fromB = 2;\n');
    await mkdir(sourceDir, { recursive: true });
    const incomingFile = join(sourceDir, 'demo.js');
    await writeFile(incomingFile, 'console.log("NEW_VERSION");\n');

    backend = await startDesktopBackend({
      pluginDir,
      settingsDir,
      engineBinDir,
      python: join(tempDir, 'no-python-allowed'),
      native: fakeNative(),
    });

    const controller = new WorkspaceController((name, args) => backend!.callTool(name, args as Record<string, unknown>));
    controllerRef = controller;
    await controller.init();
    expect(controller.getSnapshot().ready).toBe(true);

    await controller.addProject({ root: projectRoot, name: '真实内核项目' });
    expect(controller.draft().root).toBe(projectRoot);

    // Same-name preview identity against real files
    controller.previewTreeFile({ name: 'index.js', relative_path: 'a/index.js' });
    await waitFor(() => controller.getSnapshot().codeContent.text.includes('fromA = 1'));
    expect(controller.getSnapshot().codeContent.fullPath).toBe('a/index.js');
    controller.previewTreeFile({ name: 'index.js', relative_path: 'b/index.js' });
    await waitFor(() => controller.getSnapshot().codeContent.text.includes('fromB = 2'));
    expect(controller.getSnapshot().codeContent.label).toBe('b/index.js');

    // Pre-existing target conflicts with incoming demo.js
    const targetFile = join(projectRoot, 'frontend', 'scripts', 'dhcnewpro', 'dhcemc', 'demo.js');
    await mkdir(join(projectRoot, 'frontend', 'scripts', 'dhcnewpro', 'dhcemc'), { recursive: true });
    await writeFile(targetFile, 'ORIGINAL_TARGET\n');

    controller.setRequirementField('id', '70001');
    controller.setRequirementField('title', '冲突策略闭环');
    controller.addPaths([incomingFile]);
    controller.setConflict('skip');
    await controller.previewImport();
    expect(controller.draft().preview, JSON.stringify(controller.draft().summaryOverride)).not.toBeNull();
    expect(controller.canImport()).toBe(true);

    const tickBefore = controller.getSnapshot().treeRefreshTick;
    await controller.runImport();
    expect(controller.draft().importResult?.ok, JSON.stringify(controller.draft().importResult)).toBe(true);
    expect(await readFile(targetFile, 'utf8')).toBe('ORIGINAL_TARGET\n');
    expect(controller.getSnapshot().treeRefreshTick).toBeGreaterThan(tickBefore);
    expect(controller.draft().promptTarget?.requirement_dir).toBeTruthy();
    expect(controller.draft().selectedTicket).toBeTruthy();

    // Now backup-replace actually replaces and backs up original bytes
    await controller.previewImport({ switchToPlan: false });
    controller.setConflict('backup-replace');
    await controller.runImport({ switchToPlan: false });
    expect(controller.draft().importResult?.ok).toBe(true);
    expect(await readFile(targetFile, 'utf8')).toContain('NEW_VERSION');
    expect(await findBackupContent(projectRoot, 'ORIGINAL_TARGET\n')).toBe(true);

    // History search finds imported work packages via real requirement_index exe
    controller.setHistoryQuery('冲突策略');
    await controller.searchHistory();
    expect(controller.draft().historyResponse?.items?.length).toBeGreaterThan(0);
    const first = controller.draft().historyResponse!.items![0];
    controller.generateHistoryPrompt(first, controller.draft().historyResponse?.project_root);
    expect(controller.getSnapshot().tabs.active).toBe('prompts');
    expect(controller.draft().promptText).toContain(controller.draft().promptTarget!.requirement_dir);

    // Create blank requirement creates directory without importing current sources
    controller.switchToManual();
    controller.setRequirementField('id', '70002');
    controller.setRequirementField('title', '空白需求');
    await controller.createEmptyRequirement();
    expect(controller.draft().importResult?.ok, JSON.stringify(controller.draft().importResult)).toBe(true);
  }, 120_000);
});

async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise(r => setTimeout(r, 50));
  }
}
