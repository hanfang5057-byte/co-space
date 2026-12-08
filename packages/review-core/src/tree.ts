import type { FolderNode, ReviewTree, ReviewTreeNode } from './model.ts';

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};
const siblings = (nodes: ReviewTreeNode[], parentId: string | null | undefined): ReviewTreeNode[] =>
  nodes
    .filter((node) => (node.parentId || null) === (parentId || null))
    .sort((a, b) => a.sortOrder - b.sortOrder);

export function validateTreeParent(
  nodes: ReviewTreeNode[],
  parentId?: string | null,
): string | null {
  if (parentId && !nodes.some((node) => node.id === parentId && node.kind === 'folder'))
    fail('DOCUMENT_NOT_FOUND', 'Parent folder was not found');
  return parentId || null;
}

interface TreeCommand {
  type: 'createFolder' | 'moveNode' | 'deleteFolder' | 'renameFolder';
  parentId?: string | null;
  nodeId?: string;
  beforeNodeId?: string | null;
  name?: string;
}
interface TreeCommandResult {
  nodes: ReviewTreeNode[];
  result:
    ReviewTreeNode | { nodeId: string; name?: string; deleted?: boolean; parentId?: string | null };
}
/**
 * Normalize one folder name.
 *
 * Folder paths are slash-joined, so a name containing a separator, a control
 * character, or a dot segment could never be addressed again; reject it at the
 * point of creation instead of storing an unreachable folder.
 */
const folderName = (value: unknown): string => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 100 || name === '.' || name === '..' || /[/\\\p{Cc}]/u.test(name))
    return fail('INVALID_INPUT', 'Folder name is invalid');
  return name;
};

export function applyTreeCommand(
  tree: Pick<ReviewTree, 'nodes'>,
  command: { type: 'createFolder'; parentId?: string | null; name: string },
  options?: { createId?: () => string; now?: () => string },
): { nodes: ReviewTreeNode[]; result: FolderNode };
export function applyTreeCommand(
  tree: Pick<ReviewTree, 'nodes'>,
  command: TreeCommand,
  options?: { createId?: () => string; now?: () => string },
): TreeCommandResult;
export function applyTreeCommand(
  tree: Pick<ReviewTree, 'nodes'>,
  command: TreeCommand,
  {
    createId = () => {
      const id = globalThis.crypto?.randomUUID?.();
      if (!id) throw new Error('A secure random UUID provider is unavailable');
      return id;
    },
    now = () => new Date().toISOString(),
  }: { createId?: () => string; now?: () => string } = {},
): TreeCommandResult {
  if (!tree || !Array.isArray(tree.nodes))
    fail('UNSUPPORTED_SCHEMA', 'Tree is not compatible with the review model');
  const nodes = structuredClone(tree.nodes);
  const find = (id: string) => nodes.find((node) => node.id === id);
  if (command.type === 'createFolder') {
    const name = folderName(command.name);
    if (
      command.parentId &&
      !nodes.some((node) => node.id === command.parentId && node.kind === 'folder')
    )
      fail('DOCUMENT_NOT_FOUND', 'Parent folder was not found');
    const timestamp = now();
    const folder: FolderNode = {
      id: `folder-${createId()}`,
      kind: 'folder',
      parentId: command.parentId || null,
      name,
      sortOrder: siblings(nodes, command.parentId).length,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    nodes.push(folder);
    return { nodes, result: folder };
  }
  const node = find(command.nodeId ?? '');
  if (!node) return fail('DOCUMENT_NOT_FOUND', 'Tree node was not found');
  if (command.type === 'renameFolder') {
    if (node.kind !== 'folder') return fail('DOCUMENT_NOT_FOUND', 'Folder was not found');
    const name = folderName(command.name);
    node.name = name;
    node.updatedAt = now();
    return { nodes, result: { nodeId: node.id, name } };
  }
  if (command.type === 'deleteFolder') {
    if (node.kind !== 'folder') return fail('DOCUMENT_NOT_FOUND', 'Folder was not found');
    if (nodes.some((item) => item.parentId === node.id))
      fail('FOLDER_NOT_EMPTY', 'Folder must be empty before deletion');
    return {
      nodes: nodes.filter((item) => item.id !== node.id),
      result: { nodeId: node.id, deleted: true },
    };
  }
  if (command.type === 'moveNode') {
    const parentId = command.parentId || null;
    if (parentId && !nodes.some((item) => item.id === parentId && item.kind === 'folder'))
      fail('INVALID_INPUT', 'Destination must be a folder');
    if (node.kind === 'folder') {
      let current = parentId;
      while (current) {
        if (current === node.id)
          fail('INVALID_INPUT', 'A folder cannot be moved into itself or a descendant');
        current = find(current)?.parentId || null;
      }
    }
    const destination = siblings(
      nodes.filter((item) => item.id !== node.id),
      parentId,
    );
    const index = command.beforeNodeId
      ? destination.findIndex((item) => item.id === command.beforeNodeId)
      : destination.length;
    if (index < 0) fail('INVALID_INPUT', 'Destination order is invalid');
    destination.splice(index, 0, node);
    node.parentId = parentId;
    destination.forEach((item, sortOrder) => {
      item.sortOrder = sortOrder;
      if (item.kind === 'folder') item.updatedAt = now();
    });
    return { nodes, result: { nodeId: node.id, parentId } };
  }
  return fail('METHOD_NOT_FOUND', 'Unsupported tree command');
}
