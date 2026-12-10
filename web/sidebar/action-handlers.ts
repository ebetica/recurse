// App startup connects sidebar actions to their tree, draft and selection owners.

type StartDraft = (backendLabel?: string, tags?: string[]) => void;

export let refreshSidebarTree: () => Promise<void>;
export let startDraft: StartDraft;
export let openAgent: (id: string) => void;

export function configureSidebarActions(actions: {
  refreshTree: typeof refreshSidebarTree;
  startDraft: StartDraft;
  openAgent: typeof openAgent;
}): void {
  ({ refreshTree: refreshSidebarTree, startDraft, openAgent } = actions);
}
