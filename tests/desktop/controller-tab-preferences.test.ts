import { describe, expect, it } from 'vitest';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';
import { ALL_TAB_IDS, DEFAULT_TABS } from '../../src/shared/workspace/constants.ts';

const callTool = async () => ({ structuredContent: {} });

describe('WorkspaceController tab preferences', () => {
  it('initializes tabs from provided preferences', () => {
    const controller = new WorkspaceController(callTool, {
      tabPreferences: { defaultActiveTab: 'bos', defaultOpenTabs: ['sources', 'bos'], tabOrder: ['bos', 'sources', ...ALL_TAB_IDS.filter(id => id !== 'bos' && id !== 'sources')] },
    });
    expect(controller.getSnapshot().tabs).toEqual({ open: ['bos', 'sources'], active: 'bos' });
  });

  it('applies saved preferences immediately and uses them in restoreDefaultTabs and getTabOrder', () => {
    const controller = new WorkspaceController(callTool);
    expect(controller.getSnapshot().tabs).toEqual({ open: [...DEFAULT_TABS], active: 'requirement' });

    controller.activateTab('history');
    const nextOrder = ['plan', 'bos', ...ALL_TAB_IDS.filter(id => id !== 'plan' && id !== 'bos')];
    controller.applyWorkspacePreferences({ defaultActiveTab: 'plan', defaultOpenTabs: ['plan', 'bos'], tabOrder: nextOrder });

    expect(controller.getSnapshot().tabs).toEqual({ open: ['plan', 'bos'], active: 'plan' });
    expect(controller.getTabOrder()).toEqual(nextOrder);

    controller.activateTab('history');
    controller.closeTab('plan');
    controller.restoreDefaultTabs();
    expect(controller.getSnapshot().tabs).toEqual({ open: ['plan', 'bos'], active: 'plan' });
  });
});
