import { SpaceHome, type HomeDocument, type HomeFilter, type HomeSort } from './SpaceHome.tsx';
import { ServiceGate } from './ServiceGate.tsx';
import { browserDiagnosticsSnapshot } from '../../diagnostics/src/browser.ts';
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DraftGuardContext } from './service-context.ts';
import {
  Trash2,
  Plus,
  ArrowLeft,
  Pencil,
  Folder,
  FileText,
  Library,
  ChevronRight,
  ChevronDown,
  Home,
  Clock3,
  StickyNote,
  Activity,
  DatabaseBackup,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { BRAND, brandIcon as cospaceIcon } from '../../brand/brand.ts';
import { errorText, defaultT, errorHasCode } from './locale.ts';
import { displayBuildVersion } from './build-version.ts';
import { sortHomeDocuments } from './home-documents.ts';
import { useCurrentUser } from './current-user.ts';
import { themeRootProps } from './theme/index.ts';
import type { ReviewTreeNode } from '@cospace/review-core';
import {
  MAX_DOCUMENT_TITLE_LENGTH,
  findDocumentTitle,
  renameDocumentTitle,
  validateDocumentTitle,
} from '@cospace/document-title';
import {
  documentEditBlockers,
  EDIT_BLOCKER_KEYS,
  type EditBlocker,
} from './document-session-state.ts';
import { SpaceAlertDialog, SpaceDialog } from './SpaceDialog.tsx';
import type { SpaceAdapter, SpaceApi } from './space-adapter.ts';
import type { Translator } from './locale.ts';
import { useSpaceReview } from './use-space-review.ts';
import { createId as requestId } from '@cospace/id';
import { SpaceAgentPromptDialog, copyTextWithFallback } from './DocumentActions.tsx';
import { IconButton } from './ReviewControls.tsx';
import { SpaceDocumentView } from './SpaceDocumentView.tsx';
import { SpaceProfileBackupDialog } from './SpaceProfileBackupDialog.tsx';
import {
  createSampleWorkspace,
  sampleDocumentTemplate,
  type SampleLanguage,
  type SampleWorkspace,
} from '@cospace/sample-workspace';
import { SampleExperienceContext } from './sample-experience-context.ts';
import './space.css';

export {
  ModeSwitch,
  ReviewSendButton,
  ReviewToolsMenu,
  ReviewZoomControls,
  SpaceSurfaceHeader,
  documentSaveState,
} from './ReviewControls.tsx';
export type { SpaceAdapter } from './space-adapter.ts';
export { useSpaceReview } from './use-space-review.ts';
export { SpaceAgentPromptDialog, useDocumentExport } from './DocumentActions.tsx';
export { SpaceDocumentPreferencesDialog, useDocumentPreferences } from './DocumentPreferences.tsx';
export { SpaceReviewSurface } from './SpaceReviewSurface.tsx';
export { mergeCommentHighlights } from './annotation-layout.ts';
export { SpaceDocumentView } from './SpaceDocumentView.tsx';

type SpaceTreeNode = ReviewTreeNode;

type TreeDialog =
  | { kind: 'createFolder'; name: string; parentId: string | null; operationId: string }
  | {
      kind: 'renameFolder';
      node: Extract<SpaceTreeNode, { kind: 'folder' }>;
      name: string;
      operationId: string;
    }
  | {
      kind: 'renameDocument';
      doc: HomeDocument;
      name: string;
      content: string;
      baseVersion: number;
      operationId: string;
    };

interface DropTarget {
  nodeId?: string;
  position?: 'before' | 'inside' | 'after';
  root?: true;
}

type DiagnosticSummary = string;

/**
 * Backwards-compatible export of the core rename rule. Only an explicit
 * leading title changes; all other body text is preserved byte for byte.
 */
export function renameMarkdownTitle(content: string, title: unknown): string {
  return renameDocumentTitle(content, title);
}

const localBuildVersion =
  typeof __COSPACE_BUILD_VERSION__ === 'undefined' ? 'development' : __COSPACE_BUILD_VERSION__;

const debugBuild =
  typeof __COSPACE_DEBUG_BUILD__ !== 'undefined' && __COSPACE_DEBUG_BUILD__ === true;

const displayVersion = displayBuildVersion(localBuildVersion, debugBuild);

export function CospaceMark({ className = '' }: { className?: string }) {
  return <img className={className} src={cospaceIcon} alt="" aria-hidden="true" />;
}

function BrandLockup({ versionIndicator }: { versionIndicator: React.ReactNode }) {
  return (
    <div className="space-brand-lockup">
      <CospaceMark className="space-brand-lockup-icon" />
      <span className="space-brand-lockup-copy">
        <strong>{BRAND.name.en}</strong>
        <span className="space-brand-lockup-version">{versionIndicator}</span>
      </span>
    </div>
  );
}

function SpaceAppContent({
  adapter,
  t = defaultT,
  theme,
  language = 'zh',
}: {
  adapter: SpaceAdapter;
  t?: Translator;
  theme?: { tokens?: Record<string, string> };
  language?: SampleLanguage;
}) {
  const sessionId = adapter.conversation?.current?.id || null;
  const api: SpaceApi = adapter.reviewApi.request;
  const [documents, setDocuments] = useState<HomeDocument[]>([]),
    [tree, setTree] = useState<{ treeRevision: number; nodes: SpaceTreeNode[] }>({
      treeRevision: 0,
      nodes: [],
    }),
    [folderId, setFolderId] = useState<string | null>(null),
    [expanded, setExpanded] = useState<Record<string, boolean>>({}),
    [docId, setDocId] = useState<string | null>(
      () => adapter.navigation?.getDocumentId?.() || null,
    ),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [autoEditDocId, setAutoEditDocId] = useState<string | null>(null);
  const [filter, setFilter] = useState<HomeFilter>('all'),
    [sort, setSort] = useState<HomeSort>('recent');
  const [deleteTarget, setDeleteTarget] = useState<HomeDocument | null>(null);
  const [treeDialog, setTreeDialog] = useState<TreeDialog | null>(null);
  const [treeDialogError, setTreeDialogError] = useState('');
  const [treeDialogNotice, setTreeDialogNotice] = useState('');
  const [renameRestriction, setRenameRestriction] = useState<{
    doc: HomeDocument;
    blockers: EditBlocker[];
  } | null>(null);
  const [promptTask, setPromptTask] = useState<{
    kind: 'create' | 'review';
    docId?: string;
  } | null>(null);
  const [diagnosticSummary, setDiagnosticSummary] = useState<DiagnosticSummary | null>(null),
    [diagnosticCopyState, setDiagnosticCopyState] = useState('');
  const [profileBackupOpen, setProfileBackupOpen] = useState(false);
  const [documentsLoaded, setDocumentsLoaded] = useState(false);
  const [sampleOpen, setSampleOpen] = useState(false);
  const sampleOfferChecked = useRef(false);
  const diagnosticTitleId = useId();
  const [narrowWorkbench, setNarrowWorkbench] = useState(false),
    [sidebarOpen, setSidebarOpen] = useState(() => !docId);
  const docIdRef = useRef(docId);
  docIdRef.current = docId;
  const sampleEligibleRef = useRef(false);
  sampleEligibleRef.current = !docId && !busy && documents.length === 0 && tree.nodes.length === 0;
  const [draggedNodeId, setDraggedNodeId] = useState<string | null>(null),
    [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const workbenchShellRef = useRef<HTMLDivElement | null>(null);
  const narrowWorkbenchRef = useRef(false);
  const deleteTitleId = useId();
  const treeDialogTitleId = useId(),
    treeDialogNameId = useId();
  const user = useCurrentUser(adapter.identity?.getCurrentUser);
  const draftGuards = useContext(DraftGuardContext);
  const translateNow = useRef(t);
  translateNow.current = t;
  const call = api;
  useEffect(() => {
    const element = workbenchShellRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const narrow = entry.contentRect.width < 920;
      if (narrowWorkbenchRef.current !== narrow) {
        narrowWorkbenchRef.current = narrow;
        setNarrowWorkbench(narrow);
        if (!docIdRef.current) setSidebarOpen(!narrow);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const selectDocument = useCallback(
    async (next: string | null, { replace = false }: { replace?: boolean } = {}) => {
      if (next !== docId && draftGuards && !(await draftGuards.prepare())) {
        setError(t('service.unsavedChanges'));
        return false;
      }
      adapter.navigation?.setDocumentId?.(next, { replace });
      setDocId(next || null);
      if (next) setSidebarOpen(false);
      else if (!narrowWorkbench) setSidebarOpen(true);
      return true;
    },
    [adapter.navigation, narrowWorkbench, docId, draftGuards, t],
  );
  useEffect(() => {
    if (!adapter.navigation?.getDocumentId) return;
    const navigation = adapter.navigation;
    if (!navigation) return;
    const onPopState = () => {
      void (async () => {
        const next = navigation.getDocumentId?.() || null;
        if (next !== docIdRef.current && draftGuards && !(await draftGuards.prepare())) {
          navigation.setDocumentId?.(docIdRef.current, { replace: true });
          setError(t('service.unsavedChanges'));
          return;
        }
        setDocId(next);
        if (next) setSidebarOpen(false);
      })();
    };
    window.addEventListener('popstate', onPopState);
    const unsubscribe = adapter.navigation.subscribeDocumentId?.(onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      unsubscribe?.();
    };
  }, [adapter.navigation, draftGuards, t]);
  const documentsSnapshot = useRef<string | null>(null);
  const reloadDocs = useCallback(async () => {
    const snapshot = await call('getTreeSnapshot', {});
    const list = snapshot.documents || [];
    const signature = JSON.stringify(list);
    if (signature !== documentsSnapshot.current) {
      documentsSnapshot.current = signature;
      setDocuments(list);
    }
    setTree({ treeRevision: snapshot.treeRevision || 0, nodes: snapshot.nodes || [] });
    return list;
  }, [call]);
  const review = useSpaceReview(api, docId, sessionId, t, adapter, autoEditDocId, {
    changeSync: true,
    receiveChangesWhileHidden: adapter.receiveChangesWhileHidden,
    onListRefresh: () => reloadDocs(),
    onDocumentDeleted: () => {
      void selectDocument(null);
    },
  });
  useEffect(() => {
    let cancelled = false;
    reloadDocs()
      .then(() => {
        if (!cancelled) setDocumentsLoaded(true);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e, translateNow.current));
      });
    return () => {
      cancelled = true;
    };
  }, [reloadDocs]);
  useEffect(() => {
    const onboarding = adapter.sampleOnboarding;
    if (!onboarding || sampleOfferChecked.current || !documentsLoaded) return;
    sampleOfferChecked.current = true;
    void (async () => {
      try {
        if (await onboarding.sampleOffered()) return;
        // A slow host preference read must not cover a document created while it
        // was pending, so consult the current workspace state after the await.
        if (sampleEligibleRef.current) setSampleOpen(true);
        await onboarding.markSampleOffered();
      } catch {
        // First-run help is optional; a blocked preference must not block the workbench.
      }
    })();
  }, [adapter.sampleOnboarding, documentsLoaded]);
  useEffect(() => {
    if (!docId) return;
    const node = tree.nodes.find(
      (item): item is Extract<SpaceTreeNode, { kind: 'document' }> =>
        item.kind === 'document' && item.documentId === docId,
    );
    if (!node) return;
    const ancestors: string[] = [];
    let parent = node.parentId;
    while (parent) {
      ancestors.push(parent);
      parent = tree.nodes.find((item) => item.id === parent)?.parentId ?? null;
    }
    setExpanded((current) => ({
      ...current,
      ...Object.fromEntries(ancestors.map((id) => [id, true])),
    }));
  }, [docId, tree]);
  const createDocumentAt = async (parentId: string | null) => {
    if (draftGuards && !(await draftGuards.prepare())) {
      setError(t('service.unsavedChanges'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await call('createDocument', {
        title: t('document.untitled'),
        parentId,
        baseTreeRevision: tree.treeRevision,
        operationId: requestId(),
      });
      if (parentId) setExpanded((current) => ({ ...current, [parentId]: true }));
      await reloadDocs();
      setAutoEditDocId(created.id);
      await selectDocument(created.id);
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const newDocument = () => createDocumentAt(folderId || null);
  const createFolder = () =>
    setTreeDialog({ kind: 'createFolder', name: '', parentId: null, operationId: requestId() });
  const renameFolder = (node: Extract<SpaceTreeNode, { kind: 'folder' }>) =>
    setTreeDialog({ kind: 'renameFolder', node, name: node.name, operationId: requestId() });
  const renameDocument = async (doc: HomeDocument) => {
    setBusy(true);
    setError('');
    try {
      const current = await call('readDocument', { docId: doc.id });
      if (!current)
        throw Object.assign(new Error(t('tree.titleError')), { code: 'DOCUMENT_NOT_FOUND' });
      const blockers = documentEditBlockers(current);
      if (!current.editable || blockers.length > 0) {
        setRenameRestriction({ doc, blockers });
        return;
      }
      setTreeDialogError('');
      setTreeDialogNotice('');
      setTreeDialog({
        kind: 'renameDocument',
        doc,
        name: current.title || doc.title || '',
        content: current.content,
        baseVersion: current.version,
        operationId: requestId(),
      });
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const saveTreeDialog = async () => {
    if (!treeDialog) return;
    const name = treeDialog.name?.trim();
    if (['createFolder', 'renameFolder', 'renameDocument'].includes(treeDialog.kind) && !name)
      return;
    if (treeDialog.kind === 'renameDocument') {
      try {
        validateDocumentTitle(name);
      } catch (error) {
        setTreeDialogError(errorText(error, t));
        return;
      }
    }
    setBusy(true);
    try {
      if (treeDialog.kind === 'createFolder')
        await call('createFolder', {
          parentId: treeDialog.parentId,
          name,
          baseTreeRevision: tree.treeRevision,
          operationId: treeDialog.operationId,
        });
      else if (treeDialog.kind === 'renameFolder')
        await call('renameFolder', {
          nodeId: treeDialog.node.id,
          name,
          baseTreeRevision: tree.treeRevision,
          operationId: treeDialog.operationId,
        });
      else if (treeDialog.kind === 'renameDocument') {
        await call('updateDocument', {
          docId: treeDialog.doc.id,
          baseVersion: treeDialog.baseVersion,
          content: renameDocumentTitle(treeDialog.content, name),
          operationId: treeDialog.operationId,
        });
      }
      setTreeDialog(null);
      setTreeDialogNotice('');
      await reloadDocs();
    } catch (e) {
      if (treeDialog.kind === 'createFolder' && errorHasCode(e, 'TREE_CONFLICT'))
        await reloadDocs().catch(() => {});
      if (treeDialog.kind === 'renameDocument' && errorHasCode(e, 'TITLE_TOO_LONG')) {
        setTreeDialogError(errorText(e, t));
        return;
      }
      if (
        treeDialog.kind === 'renameDocument' &&
        (errorHasCode(e, 'VERSION_CONFLICT') ||
          errorHasCode(e, 'EDIT_REQUIRES_UNANNOTATED_DOCUMENT'))
      ) {
        try {
          const current = await call('readDocument', { docId: treeDialog.doc.id });
          if (!current)
            throw Object.assign(new Error(t('tree.titleError')), {
              code: 'DOCUMENT_NOT_FOUND',
            });
          const blockers = documentEditBlockers(current);
          if (!current.editable || blockers.length > 0) {
            setTreeDialog(null);
            setRenameRestriction({ doc: treeDialog.doc, blockers });
            return;
          }
          setTreeDialog({
            kind: 'renameDocument',
            doc: treeDialog.doc,
            name: treeDialog.name,
            content: current.content,
            baseVersion: current.version,
            operationId: requestId(),
          });
          setTreeDialogError('');
          setTreeDialogNotice(t('home.renameRefreshed'));
          return;
        } catch (refreshError) {
          setError(errorText(refreshError, t));
          return;
        }
      }
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const deleteFolder = async (node: Extract<SpaceTreeNode, { kind: 'folder' }>) => {
    if (!window.confirm(t('tree.confirmDeleteFolder', { name: node.name }))) return;
    setBusy(true);
    try {
      await call('deleteFolder', {
        nodeId: node.id,
        baseTreeRevision: tree.treeRevision,
        operationId: requestId(),
      });
      if (folderId === node.id) setFolderId(node.parentId || null);
      await reloadDocs();
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const deleteDocument = async () => {
    if (!deleteTarget) return;
    if (docId === deleteTarget.id && draftGuards && !(await draftGuards.prepare())) {
      setError(t('service.unsavedChanges'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await call('deleteDocument', { docId: deleteTarget.id, operationId: requestId() });
      await reloadDocs();
      setDeleteTarget(null);
      if (docId === deleteTarget.id) await selectDocument(null);
    } catch (e) {
      setError(errorText(e, translateNow.current));
    } finally {
      setBusy(false);
    }
  };
  const backToHome = async () => {
    if (review.editing) {
      const saved = await review.switchToReview();
      if (!saved) return false;
    }
    return selectDocument(null);
  };
  const goToSection = async (
    section: string,
    nextFilter: HomeFilter = 'all',
    nextSort: HomeSort = sort,
  ) => {
    if (docId && !(await backToHome())) return;
    setWorkbenchSection(section);
    setFolderId(null);
    setFilter(nextFilter);
    setSort(nextSort);
    if (narrowWorkbench) setSidebarOpen(false);
  };
  const pendingTotal = documents.reduce((total, item) => total + (item.pending || 0), 0);
  const shownDocuments = useMemo(() => {
    const descendants = new Set<string>();
    const visit = (id: string | null) => {
      for (const node of tree.nodes.filter((item) => (item.parentId || null) === id)) {
        if (node.kind === 'document') descendants.add(node.documentId);
        else visit(node.id);
      }
    };
    visit(folderId);
    return sortHomeDocuments(
      documents.filter(
        (item) => descendants.has(item.id) && (filter !== 'pending' || (item.pending ?? 0) > 0),
      ),
      sort,
    );
  }, [documents, tree, folderId, filter, sort]);
  const home = !docId;
  const [workbenchSection, setWorkbenchSection] = useState('home');
  if (sampleOpen) {
    return (
      <SampleExperience
        adapter={adapter}
        t={t}
        theme={theme}
        language={language}
        onExit={() => setSampleOpen(false)}
      />
    );
  }
  const docById = new Map(documents.map((item) => [item.id, item]));
  const childrenOf = (parentId: string | null) =>
    tree.nodes.filter((node) => (node.parentId || null) === parentId);
  const pathFor = (nodeId: string) => {
    const names: string[] = [];
    let node = tree.nodes.find((item) => item.id === nodeId);
    while (node) {
      names.unshift(
        node.kind === 'folder' ? node.name : docById.get(node.documentId)?.title || node.documentId,
      );
      node = tree.nodes.find((item) => item.id === node?.parentId);
    }
    return names.join(' / ');
  };
  const pathForDocument = (documentId: string) => {
    const node = tree.nodes.find(
      (item): item is Extract<SpaceTreeNode, { kind: 'document' }> =>
        item.kind === 'document' && item.documentId === documentId,
    );
    return node ? pathFor(node.id) : docById.get(documentId)?.title || documentId;
  };
  const isInsideDraggedFolder = (targetId: string, sourceId: string) => {
    let node = tree.nodes.find((item) => item.id === targetId);
    while (node) {
      if (node.id === sourceId) return true;
      const parentId = node.parentId;
      node = tree.nodes.find((item) => item.id === parentId);
    }
    return false;
  };
  const commitNodeMove = async (
    nodeId: string | null,
    parentId: string | null,
    beforeNodeId: string | null = null,
  ) => {
    if (!nodeId) return;
    setBusy(true);
    setError('');
    try {
      await call('moveNode', {
        nodeId,
        parentId,
        beforeNodeId,
        baseTreeRevision: tree.treeRevision,
        operationId: requestId(),
      });
      await reloadDocs();
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
      setDraggedNodeId(null);
      setDropTarget(null);
    }
  };
  const handleTreeDragStart = (event: React.DragEvent<HTMLElement>, node: SpaceTreeNode) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', node.id);
    setDraggedNodeId(node.id);
  };
  const getDropPosition = (
    event: React.DragEvent<HTMLElement>,
    node: SpaceTreeNode,
  ): DropTarget['position'] => {
    const bounds = event.currentTarget.getBoundingClientRect(),
      ratio = (event.clientY - bounds.top) / Math.max(bounds.height, 1);
    return node.kind === 'folder' && ratio > 0.28 && ratio < 0.72
      ? 'inside'
      : ratio < 0.5
        ? 'before'
        : 'after';
  };
  const handleTreeDragOver = (event: React.DragEvent<HTMLElement>, node: SpaceTreeNode) => {
    if (
      !draggedNodeId ||
      draggedNodeId === node.id ||
      isInsideDraggedFolder(node.id, draggedNodeId)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    const position = getDropPosition(event, node);
    setDropTarget((current) =>
      current?.nodeId === node.id && current.position === position
        ? current
        : { nodeId: node.id, position },
    );
  };
  const handleTreeDrop = (event: React.DragEvent<HTMLElement>, node: SpaceTreeNode) => {
    event.preventDefault();
    event.stopPropagation();
    const sourceId = event.dataTransfer.getData('text/plain') || draggedNodeId;
    if (!sourceId || sourceId === node.id || isInsideDraggedFolder(node.id, sourceId)) return;
    const position = getDropPosition(event, node),
      parentId = position === 'inside' ? node.id : node.parentId || null;
    const siblings = tree.nodes.filter(
      (item) => (item.parentId || null) === parentId && item.id !== sourceId,
    );
    let beforeNodeId = null;
    if (position === 'before') beforeNodeId = node.id;
    if (position === 'after') {
      const targetIndex = siblings.findIndex((item) => item.id === node.id);
      beforeNodeId = siblings[targetIndex + 1]?.id || null;
    }
    void commitNodeMove(sourceId, parentId, beforeNodeId);
  };
  const handleRootDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!draggedNodeId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget((current) => (current?.root ? current : { root: true }));
  };
  const handleRootDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!draggedNodeId) return;
    event.preventDefault();
    event.stopPropagation();
    void commitNodeMove(event.dataTransfer.getData('text/plain') || draggedNodeId, null, null);
  };
  const openFolder = async (node: Extract<SpaceTreeNode, { kind: 'folder' }>) => {
    if (docId && !(await backToHome())) return;
    setFolderId(node.id);
    setWorkbenchSection('home');
    if (narrowWorkbench) setSidebarOpen(false);
  };
  const renderTree = (parentId: string | null, depth = 0): React.ReactElement => (
    <ul className="space-tree-list">
      {childrenOf(parentId).map((node) => {
        const doc = node.kind === 'document' ? docById.get(node.documentId) : undefined;
        if (node.kind === 'document' && !doc) return null;
        const label = node.kind === 'folder' ? node.name : doc?.title || node.documentId,
          selected = node.kind === 'document' ? doc?.id === docId : !docId && node.id === folderId;
        const over = dropTarget?.nodeId === node.id;
        return (
          <li key={node.id}>
            <div
              className={`space-tree-row${selected ? ' is-selected' : ''}${draggedNodeId === node.id ? ' is-dragging' : ''}${over ? ` is-drop-${dropTarget.position}` : ''}`}
              style={{ paddingInlineStart: 8 + depth * 18 }}
              onDragOver={(event) => handleTreeDragOver(event, node)}
              onDrop={(event) => handleTreeDrop(event, node)}
            >
              {node.kind === 'folder' ? (
                <>
                  <button
                    type="button"
                    className="space-tree-toggle"
                    aria-label={
                      expanded[node.id] ? t('tree.collapseFolder') : t('tree.expandFolder')
                    }
                    aria-expanded={Boolean(expanded[node.id])}
                    onClick={() =>
                      setExpanded((value) => ({ ...value, [node.id]: !value[node.id] }))
                    }
                  >
                    {expanded[node.id] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                  <button
                    type="button"
                    draggable={!busy}
                    className="space-tree-label"
                    aria-label={t('tree.reorder', { label })}
                    aria-current={node.id === folderId ? 'page' : undefined}
                    onDragStart={(event) => handleTreeDragStart(event, node)}
                    onDragEnd={() => {
                      setDraggedNodeId(null);
                      setDropTarget(null);
                    }}
                    onClick={() => openFolder(node)}
                  >
                    <Folder size={14} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => void createDocumentAt(node.id)}
                    aria-label={t('tree.newDocumentInFolder', { name: node.name })}
                    title={t('tree.createDocument')}
                  >
                    <Plus size={14} />
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => renameFolder(node)}
                    aria-label={t('tree.renameFolder')}
                    title={t('tree.renameFolder')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => deleteFolder(node)}
                    aria-label={t('tree.deleteEmptyFolder')}
                    title={t('tree.deleteFolder')}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              ) : (
                <>
                  {depth === 0 && <span className="space-tree-toggle-spacer" aria-hidden="true" />}
                  <button
                    type="button"
                    draggable={!busy}
                    className="space-tree-label"
                    title={pathFor(node.id)}
                    aria-label={t('tree.reorder', { label })}
                    aria-current={selected ? 'page' : undefined}
                    onDragStart={(event) => handleTreeDragStart(event, node)}
                    onDragEnd={() => {
                      setDraggedNodeId(null);
                      setDropTarget(null);
                    }}
                    onClick={() => {
                      void selectDocument(doc!.id).catch((error: unknown) => {
                        setError(errorText(error, t));
                      });
                      if (narrowWorkbench) setSidebarOpen(false);
                    }}
                  >
                    <FileText size={14} aria-hidden="true" />
                    <span>{label}</span>
                    {(doc!.pending ?? 0) > 0 && <small>{doc!.pending}</small>}
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => void renameDocument(doc!)}
                    aria-label={t('tree.renameDocument')}
                    title={t('tree.renameDocument')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => setDeleteTarget(doc!)}
                    aria-label={t('tree.deleteDocument')}
                    title={t('tree.deleteDocument')}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              )}
            </div>
            {node.kind === 'folder' && expanded[node.id] && renderTree(node.id, depth + 1)}
          </li>
        );
      })}
    </ul>
  );
  const openDiagnostics = () => {
    setDiagnosticCopyState('');
    setDiagnosticSummary(
      JSON.stringify(
        {
          schemaVersion: 1,
          host: adapter.diagnostics?.host || 'unknown',
          version: adapter.diagnostics?.version || displayVersion,
          generatedAt: new Date().toISOString(),
          missing: [
            'host logs unavailable in this summary',
            'other processes unavailable',
            'previous page sessions unavailable',
          ],
          events: browserDiagnosticsSnapshot(),
        },
        null,
        2,
      ),
    );
  };
  const copyDiagnostics = async () => {
    if (diagnosticSummary === null) return;
    try {
      await copyTextWithFallback(diagnosticSummary, adapter.clipboard?.writeText);
      setDiagnosticCopyState('copied');
    } catch {
      setDiagnosticCopyState('failed');
    }
  };
  const versionIndicator = (
    <span className="space-build-version" title={t('build.versionTitle')}>
      {displayVersion}
    </span>
  );
  return (
    <div
      {...themeRootProps('page', {
        className: 'space-app',
        tokens: (theme ?? adapter?.theme)?.tokens,
      })}
    >
      <div
        ref={workbenchShellRef}
        className={`space-workbench-shell${narrowWorkbench ? ' is-narrow' : ''}${!sidebarOpen ? ' is-collapsed' : ''}${docId ? ' has-document' : ''}${narrowWorkbench && sidebarOpen ? ' is-sidebar-open' : ''}`}
      >
        {narrowWorkbench && sidebarOpen && (
          <button
            type="button"
            className="space-workbench-scrim"
            aria-label={t('tree.closeSidebar')}
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <aside className="space-workbench-sidebar" aria-label={t('tree.workspaceNavigation')}>
          <div className="space-workbench-brand">
            <BrandLockup versionIndicator={versionIndicator} />
            <button
              type="button"
              className="space-workbench-collapse"
              aria-expanded={sidebarOpen}
              aria-label={sidebarOpen ? t('tree.collapseSidebar') : t('tree.expandSidebar')}
              title={sidebarOpen ? t('tree.collapseSidebar') : t('tree.expandSidebar')}
              onClick={() => setSidebarOpen((open) => !open)}
            >
              {sidebarOpen ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
            </button>
          </div>
          <nav className="space-workbench-primary" aria-label={t('tree.mainNavigation')}>
            <button
              type="button"
              title={t('tree.start')}
              className={workbenchSection === 'home' ? 'is-active' : ''}
              onClick={() => void goToSection('home')}
            >
              <Home size={16} />
              <span>{t('tree.start')}</span>
            </button>
            <button
              type="button"
              title={t('tree.pending')}
              className={workbenchSection === 'notes' ? 'is-active' : ''}
              onClick={() => void goToSection('notes', 'pending')}
            >
              <StickyNote size={16} />
              <span>{t('tree.pending')}</span>
              <i>{pendingTotal}</i>
            </button>
            <button
              type="button"
              title={t('diagnostics.title')}
              aria-label={t('diagnostics.title')}
              onClick={openDiagnostics}
            >
              <Activity size={16} aria-hidden="true" />
              <span>{t('diagnostics.title')}</span>
            </button>
            {adapter.profileBackup && (
              <button
                type="button"
                title={t('tree.backup')}
                onClick={() => setProfileBackupOpen(true)}
              >
                <DatabaseBackup size={16} aria-hidden="true" />
                <span>{t('tree.backup')}</span>
              </button>
            )}
            <button
              type="button"
              title={t('tree.recent')}
              className={workbenchSection === 'recent' ? 'is-active' : ''}
              onClick={() => void goToSection('recent', 'all', 'recent')}
            >
              <Clock3 size={16} />
              <span>{t('tree.recent')}</span>
            </button>
          </nav>
          <div
            className={`space-workbench-tree-head${dropTarget?.root ? ' is-drop-root' : ''}`}
            onDragOver={handleRootDragOver}
            onDrop={handleRootDrop}
            onDragLeave={() => setDropTarget((current) => (current?.root ? null : current))}
          >
            <button
              type="button"
              className="space-workbench-tree-title"
              onClick={() => void goToSection('home')}
            >
              <Library size={14} aria-hidden="true" />
              <span>{t('tree.space')}</span>
            </button>
            <button
              type="button"
              className="space-workbench-add"
              aria-label={t('tree.newFolder')}
              title={t('tree.newFolder')}
              onClick={createFolder}
            >
              <Plus size={15} />
            </button>
          </div>
          <div className="space-workbench-tree-scroll">{renderTree(null)}</div>
        </aside>
        <div className="space-workbench-main">
          {home ? (
            <SpaceHome
              t={t}
              sectionTitle={
                workbenchSection === 'notes'
                  ? t('home.sectionPending')
                  : folderId
                    ? tree.nodes.find(
                        (node): node is Extract<SpaceTreeNode, { kind: 'folder' }> =>
                          node.id === folderId && node.kind === 'folder',
                      )?.name || t('home.sectionDirectory')
                    : t('home.sectionDocuments')
              }
              documents={shownDocuments}
              hasDocuments={documents.length > 0}
              inFolder={Boolean(folderId)}
              filter={filter}
              sort={sort}
              busy={busy}
              pathForDocument={pathForDocument}
              onFilterChange={setFilter}
              onSortChange={setSort}
              onNewDocument={newDocument}
              onCreateFolder={createFolder}
              {...(adapter.sampleOnboarding ? { onSampleOpen: () => setSampleOpen(true) } : {})}
              {...(adapter.prompts
                ? { onAgentCreate: () => setPromptTask({ kind: 'create' }) }
                : {})}
              onSelectDocument={selectDocument}
              onDeleteDocument={setDeleteTarget}
            />
          ) : (
            <>
              <SpaceDocumentView
                review={review}
                docId={docId}
                user={user}
                adapter={adapter}
                sessionId={sessionId}
                t={t}
                busy={busy}
                leading={
                  <IconButton
                    className="space-back"
                    label={t('home.back')}
                    disabled={busy || review.busy}
                    onClick={backToHome}
                  >
                    <ArrowLeft size={17} aria-hidden="true" />
                  </IconButton>
                }
              />
            </>
          )}
        </div>
      </div>
      {!home && (
        <div className="space-message" role="status" aria-live="polite">
          {review.editSaveError ? '' : review.doc ? review.message : ''}
        </div>
      )}
      <SpaceAlertDialog
        open={Boolean(error || review.error || review.syncError)}
        title={t('dialog.errorTitle')}
        description={error || review.error || review.syncError}
        closeLabel={t('dialog.close')}
        confirmLabel={t('dialog.dismiss')}
        onClose={() => {
          setError('');
          review.dismissError();
        }}
      />
      <SpaceDialog
        open={diagnosticSummary !== null}
        allowWhenBlocked
        onClose={() => setDiagnosticSummary(null)}
        labelledBy={diagnosticTitleId}
        title={t('diagnostics.title')}
        closeLabel={t('dialog.close')}
        actions={
          <>
            <button type="button" onClick={() => setDiagnosticSummary(null)}>
              {t('dialog.close')}
            </button>
            <button type="button" className="is-primary" onClick={() => void copyDiagnostics()}>
              {t('diagnostics.copy')}
            </button>
          </>
        }
      >
        <p>{t('diagnostics.description')}</p>
        <textarea
          aria-label={t('diagnostics.title')}
          readOnly
          rows={12}
          value={diagnosticSummary || ''}
          style={{ width: '100%' }}
        />
        <p role="status">{diagnosticCopyState ? t(`diagnostics.${diagnosticCopyState}`) : ''}</p>
      </SpaceDialog>
      {adapter.profileBackup && (
        <SpaceProfileBackupDialog
          adapter={adapter}
          t={t}
          open={profileBackupOpen}
          onClose={() => setProfileBackupOpen(false)}
        />
      )}
      <SpaceAgentPromptDialog
        task={promptTask}
        adapter={adapter}
        t={t}
        onClose={() => setPromptTask(null)}
      />
      <SpaceDialog
        open={Boolean(treeDialog)}
        onClose={() => {
          setTreeDialog(null);
          setTreeDialogError('');
          setTreeDialogNotice('');
        }}
        labelledBy={treeDialogTitleId}
        title={
          treeDialog?.kind === 'createFolder'
            ? t('home.treeDialog.createFolder')
            : treeDialog?.kind === 'renameFolder'
              ? t('home.treeDialog.renameFolder')
              : t('home.treeDialog.renameDocument')
        }
        closeLabel={t('dialog.close')}
        closeOnBackdrop
        className="space-tree-dialog"
        actions={
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setTreeDialog(null);
                setTreeDialogError('');
                setTreeDialogNotice('');
              }}
            >
              {t('home.cancel')}
            </button>
            <button
              type="button"
              className="is-primary"
              disabled={
                busy ||
                !treeDialog?.name?.trim() ||
                (treeDialog?.kind === 'renameDocument' &&
                  ([...treeDialog.name.trim()].length > MAX_DOCUMENT_TITLE_LENGTH ||
                    Boolean(treeDialogError)))
              }
              onClick={() => void saveTreeDialog()}
            >
              {busy ? t('home.processing') : t('home.save')}
            </button>
          </>
        }
      >
        <label className="space-tree-dialog-field" htmlFor={treeDialogNameId}>
          <span>
            {treeDialog?.kind === 'renameDocument' ? t('home.documentName') : t('home.folderName')}
          </span>
          <input
            id={treeDialogNameId}
            autoFocus
            maxLength={treeDialog?.kind === 'renameDocument' ? undefined : 120}
            aria-invalid={
              treeDialog?.kind === 'renameDocument' &&
              ([...treeDialog.name.trim()].length > MAX_DOCUMENT_TITLE_LENGTH ||
                Boolean(treeDialogError))
                ? true
                : undefined
            }
            value={treeDialog?.name || ''}
            onChange={(event) => {
              const name = event.target.value;
              setTreeDialogError('');
              setTreeDialogNotice('');
              setTreeDialog((current) => {
                if (!current) return null;
                if (current.kind === 'renameDocument')
                  return {
                    ...current,
                    name,
                    operationId: current.name === name ? current.operationId : requestId(),
                  };
                return {
                  ...current,
                  name,
                  operationId: current.name === name ? current.operationId : requestId(),
                };
              });
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && treeDialog?.name?.trim()) {
                event.preventDefault();
                void saveTreeDialog();
              }
            }}
          />
        </label>
        {treeDialog?.kind === 'renameDocument' && (
          <>
            <p className="space-tree-dialog-help">
              {t('home.titleCount', {
                count: [...treeDialog.name.trim()].length,
                max: MAX_DOCUMENT_TITLE_LENGTH,
              })}
            </p>
            {([...treeDialog.name.trim()].length > MAX_DOCUMENT_TITLE_LENGTH ||
              Boolean(treeDialogError)) && (
              <p className="space-tree-dialog-error" role="alert">
                {treeDialogError || t('home.titleTooLong', { max: MAX_DOCUMENT_TITLE_LENGTH })}
              </p>
            )}
            {treeDialogNotice && (
              <p className="space-tree-dialog-help" role="status">
                {treeDialogNotice}
              </p>
            )}
            {treeDialog.name.trim() &&
              [...treeDialog.name.trim()].length <= MAX_DOCUMENT_TITLE_LENGTH &&
              (() => {
                const existing = findDocumentTitle(treeDialog.content);
                return (
                  <>
                    <p className="space-tree-dialog-help">
                      {existing ? t('home.renameWillReplace') : t('home.renameWillInsert')}
                    </p>
                    <pre className="space-tree-dialog-preview">
                      {existing
                        ? `# ${existing.title} → # ${treeDialog.name.trim()}`
                        : `+ # ${treeDialog.name.trim()}`}
                    </pre>
                    <p className="space-tree-dialog-help">{t('home.renameBodyUnchanged')}</p>
                  </>
                );
              })()}
          </>
        )}
        {treeDialog?.kind === 'createFolder' && (
          <p className="space-tree-dialog-help">
            {t('home.createLocation', {
              path: treeDialog.parentId ? pathFor(treeDialog.parentId) : t('home.rootLocation'),
            })}
          </p>
        )}
      </SpaceDialog>
      <SpaceDialog
        open={Boolean(renameRestriction)}
        onClose={() => setRenameRestriction(null)}
        labelledBy={treeDialogTitleId}
        title={t('tree.renameBlockedTitle')}
        closeLabel={t('dialog.close')}
        className="space-tree-dialog"
        actions={
          <>
            <button type="button" onClick={() => setRenameRestriction(null)}>
              {t('home.cancel')}
            </button>
            <button
              type="button"
              className="is-primary"
              autoFocus
              onClick={() => {
                const target = renameRestriction?.doc;
                setRenameRestriction(null);
                if (target) void selectDocument(target.id);
              }}
            >
              {t('tree.renameBlockedOpen')}
            </button>
          </>
        }
      >
        <p>{t('tree.renameBlockedDescription')}</p>
        <ul className="space-edit-blocker-list">
          {renameRestriction?.blockers.map((blocker) => (
            <li key={blocker.kind}>
              <span>{t(EDIT_BLOCKER_KEYS[blocker.kind], { count: blocker.count })}</span>
            </li>
          ))}
        </ul>
        {renameRestriction?.blockers.length === 0 && <p>{t('edit.unavailableReason')}</p>}
      </SpaceDialog>
      <SpaceDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        labelledBy={deleteTitleId}
        title={t('document.deleteTitle')}
        closeLabel={t('dialog.close')}
        className="space-delete-dialog"
        actions={
          <>
            <button type="button" autoFocus disabled={busy} onClick={() => setDeleteTarget(null)}>
              {t('document.deleteCancel')}
            </button>
            <button type="button" className="is-danger" disabled={busy} onClick={deleteDocument}>
              {t('document.deleteConfirm')}
            </button>
          </>
        }
      >
        <p>
          {t('document.deleteDescription', {
            title: deleteTarget?.title || deleteTarget?.id || '',
          })}
        </p>
      </SpaceDialog>
    </div>
  );
}

function sampleAdapterFor(base: SpaceAdapter, workspace: SampleWorkspace): SpaceAdapter {
  let documentId: string | null = workspace.docId;
  const interactiveCapabilities = new Set<string>([
    'files.export.save',
    'clipboard.write',
    'identity.current.read',
  ]);
  return {
    capabilities: {
      ...base.capabilities,
      declared: base.capabilities.declared.filter((item) => interactiveCapabilities.has(item)),
      available: base.capabilities.available.filter((item) => interactiveCapabilities.has(item)),
    },
    reviewApi: { version: 1, request: workspace.request },
    diagnostics: base.diagnostics,
    identity: base.identity,
    files: base.files,
    clipboard: base.clipboard,
    navigation: {
      getDocumentId: () => documentId,
      setDocumentId: (next) => {
        documentId = next;
      },
    },
  };
}

function SampleExperience({
  adapter,
  t,
  theme,
  language,
  onExit,
}: {
  adapter: SpaceAdapter;
  t: Translator;
  theme?: { tokens?: Record<string, string> };
  language: SampleLanguage;
  onExit: () => void;
}) {
  const [generation, setGeneration] = useState(0);
  const [workspace, setWorkspace] = useState<SampleWorkspace | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setWorkspace(null);
    setFailed(false);
    void createSampleWorkspace(sampleDocumentTemplate(language))
      .then((next) => {
        if (!cancelled) setWorkspace(next);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [generation, language]);

  const nestedAdapter = useMemo(
    () => (workspace ? sampleAdapterFor(adapter, workspace) : null),
    [adapter, workspace],
  );
  const restart = () => setGeneration((value) => value + 1);

  return (
    <div
      {...themeRootProps('page', {
        className: 'space-app space-sample-experience',
        tokens: (theme ?? adapter.theme)?.tokens,
      })}
    >
      <div className="space-sample-banner" role="region" aria-label={t('sample.bannerLabel')}>
        <div className="space-sample-banner-copy">
          <strong>{t('sample.bannerLabel')}</strong>
          <span>{t('sample.bannerDescription')}</span>
        </div>
        <div className="space-sample-actions">
          <button type="button" onClick={restart}>
            {t('sample.restart')}
          </button>
          <button type="button" className="is-primary" data-sample-exit onClick={onExit}>
            {t('sample.exit')}
          </button>
        </div>
      </div>
      <div className="space-sample-workspace">
        {nestedAdapter && workspace ? (
          <SampleExperienceContext.Provider value>
            <SpaceApp
              key={workspace.docId}
              adapter={nestedAdapter}
              t={t}
              theme={theme}
              language={language}
            />
          </SampleExperienceContext.Provider>
        ) : failed ? (
          <div className="space-sample-status" role="alert">
            <p>{t('sample.failed')}</p>
            <button type="button" onClick={restart}>
              {t('sample.retry')}
            </button>
          </div>
        ) : (
          <div className="space-sample-status" role="status">
            {t('sample.loading')}
          </div>
        )}
      </div>
    </div>
  );
}

export function SpaceApp({
  adapter,
  t = defaultT,
  theme,
  language = 'zh',
}: {
  adapter: SpaceAdapter;
  t?: Translator;
  theme?: { tokens?: Record<string, string> };
  language?: SampleLanguage;
}) {
  return (
    <ServiceGate adapter={adapter} t={t} theme={theme}>
      {(guarded) => <SpaceAppContent adapter={guarded} t={t} theme={theme} language={language} />}
    </ServiceGate>
  );
}
