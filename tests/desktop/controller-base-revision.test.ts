import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../../plugin/settings.mjs';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';
import { normalizeRoot } from '../../src/shared/workspace/helpers.ts';

describe('per-draft bound project revision baseline across windows (real SettingsStore)', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    dir = undefined;
  });

  it('A→B→A cross-window: B save refreshing global settings never upgrades stale A draft baseline', async () => {
    dir = await mkdtemp(join(tmpdir(), 'si-draft-base-rev-'));
    const rootA = join(dir, 'projA');
    const rootB = join(dir, 'projB');
    const seed = new SettingsStore({ dir: join(dir, 'prefs') });
    await seed.saveProject({ root: rootB, project_name: 'B-original', profile: 'hisui', routes: { js: 'b/orig' }, cls_layout: 'package' });
    await seed.saveProject({ root: rootA, project_name: 'A-original', profile: 'hisui', routes: { js: 'a/orig' }, cls_layout: 'package' });
    const prefsDir = join(dir, 'prefs');
    const otherStore = new SettingsStore({ dir: prefsDir });

    const tool = async (name: string, args: any = {}): Promise<any> => {
      if (name === 'panel_state') {
        const settings = await new SettingsStore({ dir: prefsDir }).load();
        return { settings, prompt_preferences: { remember: true, selected: 'general', templates: [], revision: '' }, defaults: { profile: 'hisui', routes: { csp: 'frontend/csp', js: 'frontend/js', css: 'frontend/css', cls: 'backend' }, cls_layout: 'package' } };
      }
      if (name === 'panel_save_settings') {
        try {
          const settings = await otherStore.saveProject({
            root: args.root,
            project_name: args.project_name || '',
            profile: args.profile,
            routes: args.routes || {},
            cls_layout: args.cls_layout || 'package',
            expectedRevision: args.expected_revision,
            expectedProjectRevision: args.expected_project_revision,
          });
          return { settings, root_exists: true };
        } catch (error: any) {
          return { isError: true, content: [{ type: 'text', text: error?.message || String(error) }] };
        }
      }
      if (name === 'panel_bos_status') return { configured: false };
      if (name === 'panel_remote_status') return { configured: false };
      return {};
    };

    const ctrl = new WorkspaceController(tool);
    await ctrl.init();
    expect(normalizeRoot(ctrl.draft().root)).toBe(normalizeRoot(rootA));
    const initialBaseA = ctrl.draft().baseProjectRevision;
    expect(initialBaseA).toBeTruthy();

    // Local draft A keeps unsubmitted edit 'A-draft'; another window writes 'A-other' to A.
    ctrl.setProjectName('A-draft');
    await otherStore.saveProject({ root: rootA, project_name: 'A-other', profile: 'hisui', routes: { js: 'other/js' } });

    // Switch to B, save B-mine successfully -> global settings refresh includes A-other's new revision.
    ctrl.switchProject(rootB);
    ctrl.setProjectName('B-mine');
    expect(await ctrl.saveSettings()).toBe(true);
    expect(ctrl.getSnapshot().settings?.projects).toBeTruthy();

    // Switch back to A: draft A still holds 'A-draft' and must NOT overwrite A-other.
    ctrl.switchProject(rootA);
    expect(ctrl.draft().projectName).toBe('A-draft');
    expect(ctrl.draft().baseProjectRevision).toBe(initialBaseA);
    expect(await ctrl.saveSettings()).toBe(false);

    // Subsequent automatic/background save attempts also never write back after conflict.
    expect(await ctrl.saveSettings()).toBe(false);
    const diskAfterReject = await new SettingsStore({ dir: prefsDir }).load();
    const keyA = Object.keys(diskAfterReject.projects).find(k => normalizeRoot(diskAfterReject.projects[k].root) === normalizeRoot(rootA))!;
    expect(diskAfterReject.projects[keyA].project_name).toBe('A-other');
    expect(diskAfterReject.projects[keyA].routes.js).toBe('other/js');

    // Explicit user reload of A's latest rules rebinds baseline and allows editing + saving again.
    await ctrl.reloadProjectRules();
    expect(ctrl.draft().projectName).toBe('A-other');
    ctrl.setProjectName('A-after-reload');
    expect(await ctrl.saveSettings()).toBe(true);
    const diskFinal = await new SettingsStore({ dir: prefsDir }).load();
    expect(diskFinal.projects[keyA].project_name).toBe('A-after-reload');
    const keyB = Object.keys(diskFinal.projects).find(k => normalizeRoot(diskFinal.projects[k].root) === normalizeRoot(rootB))!;
    expect(diskFinal.projects[keyB].project_name).toBe('B-mine');
  });
});
