/** Return the workspace explicitly containing a session, if the host lists one. */
interface WorkspaceSummary {
  sessionIds?: unknown;
  title?: unknown;
  path?: unknown;
  workspaceId?: unknown;
  id?: unknown;
}
const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
export function workspaceNameForSession(
  workspaces: readonly WorkspaceSummary[] | null | undefined,
  sessionId: string | null | undefined,
): string | null {
  if (!sessionId || !Array.isArray(workspaces)) return null;
  const workspace = workspaces.find(
    (item) => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId),
  );
  const title = textOf(workspace?.title);
  if (!title) return null;
  const sameTitle = workspaces.filter((item) => textOf(item?.title) === title);
  if (sameTitle.length <= 1) return title;
  const path = textOf(workspace?.path);
  if (path && sameTitle.filter((item) => textOf(item?.path) === path).length === 1)
    return `${title} · ${path}`;
  const id = textOf(workspace?.workspaceId) ?? textOf(workspace?.id);
  if (id) return `${title} · ${id}`;
  return path ? `${title} · ${path}` : title;
}
