import type { FolderNode, ReviewDocument, ReviewTreeNode } from '@cospace/review-core';
import { canonical, isNonNegativeInteger, isRecord } from './records.ts';

/**
 * Placement metadata kept beside each document.
 *
 * Directory commands need every node in the tree but not every document body.
 * This row makes the tree readable without loading content; `invalid` marks a
 * stored row the current rules cannot parse so a write still fails closed.
 */
export interface DocumentPlacement {
  id: string;
  parentId: string | null;
  sortOrder: number;
  revision: number;
  createdAt?: string;
  updatedAt?: string;
  invalid?: true;
}

export function placementOf(document: ReviewDocument): DocumentPlacement {
  return {
    id: document.id,
    parentId: document.parentId ?? null,
    sortOrder: document.sortOrder ?? 0,
    revision: document.revision ?? document.version ?? 0,
    ...(typeof document.createdAt === 'string' ? { createdAt: document.createdAt } : {}),
    ...(typeof document.updatedAt === 'string' ? { updatedAt: document.updatedAt } : {}),
  };
}

/** Read one stored row into placement metadata without keeping its content. */
export function placementOfRow(row: unknown): DocumentPlacement | null {
  if (!isRecord(row) || typeof row.id !== 'string' || row.id === '') return null;
  const document = canonical(row);
  if (!document) return { id: row.id, parentId: null, sortOrder: 0, revision: 0, invalid: true };
  return placementOf(document);
}

/** Normalize one row read from the placements store. */
export function storedPlacement(value: unknown): DocumentPlacement | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '') return null;
  return {
    id: value.id,
    parentId: typeof value.parentId === 'string' ? value.parentId : null,
    sortOrder: isNonNegativeInteger(value.sortOrder) ? value.sortOrder : 0,
    revision: isNonNegativeInteger(value.revision) ? value.revision : 0,
    ...(typeof value.createdAt === 'string' ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
    ...(value.invalid === true ? { invalid: true as const } : {}),
  };
}

/** Build the derived tree nodes from placements and folders. */
export function placementNodes(
  placements: readonly DocumentPlacement[],
  folders: readonly FolderNode[],
): ReviewTreeNode[] {
  return [
    ...folders.map((folder) => ({
      ...folder,
      kind: 'folder' as const,
      parentId: folder.parentId || null,
      sortOrder: folder.sortOrder || 0,
    })),
    ...placements
      .filter((placement) => placement.invalid !== true)
      .map((placement) => ({
        id: `document:${placement.id}`,
        kind: 'document' as const,
        documentId: placement.id,
        parentId: placement.parentId || null,
        sortOrder: placement.sortOrder || 0,
        createdAt: placement.createdAt || '',
        updatedAt: placement.updatedAt || placement.createdAt || '',
      })),
  ].sort(
    (a, b) =>
      (a.parentId || '').localeCompare(b.parentId || '') ||
      a.sortOrder - b.sortOrder ||
      a.id.localeCompare(b.id),
  );
}
