import { createContext, useContext } from 'react';
import type { WorkspaceController } from '../../shared/workspace/controller.ts';
import type { ProjectDraft, WorkspaceState } from '../../shared/workspace/types.ts';

export interface WorkspaceContextValue {
  controller: WorkspaceController;
  state: WorkspaceState;
}

export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('WorkspaceContext 未提供');
  return value;
}

export function useActiveDraft(): ProjectDraft {
  const { state } = useWorkspace();
  return state.drafts[state.activeKey];
}
