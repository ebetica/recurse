// App startup connects sidebar actions to their tree and draft owners.

type StartDraft = (backendLabel?: string, tags?: string[]) => void;

export let refreshSidebarTree: () => Promise<void>;
export let startDraft: StartDraft;

export function configureSidebarActions(actions: {
  refreshTree: typeof refreshSidebarTree;
  startDraft: StartDraft;
}): void {
  ({ refreshTree: refreshSidebarTree, startDraft } = actions);
}
