/** Return the workspace explicitly containing a session, if the host lists one. */
interface WorkspaceSummary {
  sessionIds?: unknown;
  title?: unknown;
}
export function workspaceNameForSession(
  workspaces: readonly WorkspaceSummary[] | null | undefined,
  sessionId: string | null | undefined,
): string | null {
  if (!sessionId || !Array.isArray(workspaces)) return null;
  const workspace = workspaces.find(
    (item) => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId),
  );
  return typeof workspace?.title === 'string' && workspace.title.trim()
    ? workspace.title.trim()
    : null;
}
