import { useSyncExternalStore } from 'react';
import { SpaceApp, type SpaceAdapter } from '../../../packages/review-ui/src/SpaceApp.tsx';
import './theme.css';
import { SpaceDocumentReference } from '../../../packages/review-ui/src/SpaceReference.tsx';
import {
  SpaceSidebarDocument,
  SpaceSidebarTitle,
} from '../../../packages/review-ui/src/SpaceSidebar.tsx';
import {
  api as request,
  subscribeDocumentChanges,
} from '../../../packages/transport-http/client.ts';
import { NS, en, zh } from '../../../packages/review-ui/src/locale.ts';
import {
  documentIdFromReference,
  matchSpaceReference,
} from '../../../packages/review-ui/src/space-reference.ts';
import { documentTitle } from '../../../packages/review-ui/src/document-titles.ts';
import { documentIdFromDshResource, dshSpaceResourceFor } from './resource-reference.ts';
import { workspaceNameForSession } from './workspace-name.ts';
import {
  ADAPTER_CONTRACT_VERSION,
  createReviewApi,
  resolveAdapterCapabilities,
} from '../../../packages/adapter-contract/src/index.ts';
import type {
  ConversationBridge,
  HostCapability,
} from '../../../packages/adapter-contract/src/index.ts';
import adapterDeclaration from '../adapter.json' with { type: 'json' };
import {
  REFERENCE_SOURCE,
  createDocumentCache,
  documentCandidate,
  filterDocuments,
  referenceInsertFor,
} from './documents.ts';
import { createDocumentPicker } from './picker-store.ts';
import { createDocumentInserter } from './insert-documents.ts';
import { SpaceDocumentPicker } from './document-picker.tsx';
import { SpaceIcon } from './brand-icon.tsx';
import { createMainDocumentStore } from './main-document.ts';
import { registerSpaceTabMenu } from './tab-actions.tsx';
import { registerSpaceToolViews } from './tool-views.tsx';
import { REVIEW_CARD_ACTION, createReviewCardBody } from './review-card.tsx';

export const name = 'dsh-space-client';
/** Client services: slots, the current Session, copy, conversation text, and the right Sidebar. */
export const inject = [
  'slots',
  'uiSession',
  'locale',
  'uiConversation',
  'sidebarRight',
  'sidebarRightTabs',
];
export const api = request;

/** The right-Sidebar tab type this plugin owns; the id keys its body and title seats. */
const SIDEBAR_ID = 'dsh-plugin-space';
const SIDEBAR_KIND = 'space-document';
const SIDEBAR_PATTERN = 'dsh-resource://space/**';
type ServiceName =
  | 'sessions'
  | 'uiWorkspace'
  | 'workspaces'
  | 'uiSession'
  | 'uiConversation'
  | 'sidebarRight'
  | 'sidebarRightTabs'
  | 'layout'
  | 'conversation';
interface DshService {
  binding?: (id: string) => { ctx: unknown } | null | undefined;
  list?: {
    getSnapshot?: () => {
      byId?: Record<string, { title?: string; displayTitle?: string }>;
      items?: Array<{ sessionIds?: unknown; title?: unknown }>;
    };
  };
  input?: {
    for(context: unknown):
      | {
          canInsertReferences?: () => boolean;
          addReferences?: (rows: ReturnType<typeof referenceInsertFor>[]) => boolean;
        }
      | null
      | undefined;
  };
  openSession?: (id: string) => unknown;
  adapter?: { current?: SessionStore };
  userText?: { register?: (definition: unknown) => () => void };
  openResource?: (address: string) => unknown;
  register?: (definition: unknown) => () => void;
  selectPanel?: (id: string) => unknown;
}
interface SessionStore {
  subscribe?: (listener: () => void) => () => void;
  getSnapshot?: () => { key?: string } | null;
}
interface EffectScope {
  effect(callback: () => void | (() => void), label: string): void;
}
interface ActionCardScope extends EffectScope {
  actionCards?: { register(definition: unknown): () => void };
}
interface InputTriggerScope extends EffectScope {
  inputTriggers?: { registerSource(source: unknown): () => void };
}
interface CommandScope extends EffectScope {
  commandUi?: { register(definition: unknown): () => void };
  sessions?: { binding(id: string): unknown };
}
interface DshContext {
  get?(name: ServiceName): DshService | undefined;
  sessions?: DshService;
  uiWorkspace?: DshService;
  workspaces?: DshService;
  uiSession?: DshService;
  uiConversation?: DshService;
  sidebarRight?: DshService;
  sidebarRightTabs?: DshService;
  layout?: DshService;
  conversation?: DshService;
  locale: {
    bind(namespace: string): (key: string, vars?: Record<string, string | number>) => string;
    getSnapshot(): { active?: string };
    register(namespace: string, dictionaries: unknown): () => void;
  };
  slots: {
    inject(name: string, callback: () => unknown): void;
    register<P>(definition: Record<string, unknown>, component: React.ComponentType<P>): unknown;
  };
  effect(callback: () => void | (() => void), label: string): void;
  inject(names: ['actionCards'], callback: (scope: ActionCardScope) => void): void;
  inject(names: ['inputTriggers'], callback: (scope: InputTriggerScope) => void): void;
  inject(names: ['commandUi', 'sessions'], callback: (scope: CommandScope) => void): void;
}
/**
 * Read one optional client service from the context property itself.
 *
 * Every reader stays lazy: a host with a service runtime throws
 * `cannot get property "<name>" without inject` for services the plugin did not
 * declare in `inject`, so only the host without a service lookup may reach them.
 */
const directReaders: Record<ServiceName, (ctx: DshContext) => DshService | undefined> = {
  sessions: (ctx) => ctx.sessions,
  uiWorkspace: (ctx) => ctx.uiWorkspace,
  workspaces: (ctx) => ctx.workspaces,
  uiSession: (ctx) => ctx.uiSession,
  uiConversation: (ctx) => ctx.uiConversation,
  sidebarRight: (ctx) => ctx.sidebarRight,
  sidebarRightTabs: (ctx) => ctx.sidebarRightTabs,
  layout: (ctx) => ctx.layout,
  conversation: (ctx) => ctx.conversation,
};

/**
 * Resolve one client service this plugin does not declare in `inject`.
 *
 * The context's own lookup answers for services the plugin is not activated on.
 * Reading the property instead throws on a host that has a service runtime, so
 * the property is only a fallback for a host without that lookup.
 * @param ctx - client plugin context.
 * @param name - service to resolve.
 * @returns The service when this page provides it, otherwise undefined.
 */
function directService(ctx: DshContext, name: ServiceName): DshService | undefined {
  if (typeof ctx.get === 'function') return ctx.get(name);
  return directReaders[name](ctx);
}
type SendRequest = Parameters<NonNullable<ConversationBridge['send']>>[0];

function DshSpaceSidebarTitle(props: React.ComponentProps<typeof SpaceSidebarTitle>) {
  return <SpaceSidebarTitle {...props} />;
}

/**
 * Send navigation: the Host resolves or creates the conversation; the client
 * only opens the exact Session the Host reports. Keeping creation on the Host
 * means a retry and a first send cannot disagree about the target.
 * @param {object} ctx - client plugin context.
 * @returns {{canCreate: boolean, openSession: (id: string) => void}} send bridge.
 */
function createSendBridge(ctx: DshContext): ConversationBridge {
  const service = (name: ServiceName) => directService(ctx, name);
  return {
    canCreate:
      typeof service('sessions')?.binding === 'function' &&
      typeof service('uiWorkspace')?.openSession === 'function',
    getConversationLabel(sessionId: string) {
      const row = service('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId];
      return row?.title || row?.displayTitle || null;
    },
    getWorkspaceLabel(sessionId: string) {
      const items = service('workspaces')?.list?.getSnapshot?.()?.items;
      return workspaceNameForSession(items, sessionId);
    },
    open(sessionId: string) {
      try {
        const workspace = service('uiWorkspace');
        if (typeof workspace?.openSession === 'function') workspace.openSession(sessionId);
      } catch {
        /* navigation is best effort */
      }
    },
    send: (request: SendRequest) =>
      api('sendComments', {
        docId: request.documentId,
        commentIds: request.commentIds,
        ...(request.conversationId ? { sessionId: request.conversationId } : {}),
        ...(request.createConversation ? { forceNew: true } : {}),
        ...(request.excludeConversationId ? { newSessionFrom: request.excludeConversationId } : {}),
        operationId: request.requestId,
      }).then((result) => ({
        requestId: result.requestId,
        status: result.status,
        ...(result.sessionId ? { conversationId: result.sessionId } : {}),
        ...(result.createdSession ? { createdConversation: true } : {}),
      })),
  };
}

function saveExport({
  name,
  type,
  bytes,
}: {
  name: string;
  type: string;
  bytes: Uint8Array;
}): boolean {
  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  )
    return false;
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const blob = new Blob([buffer], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

function resolveDshCapabilities(ctx: DshContext, conversation: ConversationBridge | undefined) {
  const services = (name: ServiceName) => directService(ctx, name);
  const available: HostCapability[] = [];
  available.push('documents.changes.subscribe');
  if (services('uiSession')?.adapter?.current) available.push('conversation.current.read');
  // DSH registers the prompt endpoint in the server adapter. Availability can
  // still change per request, so send failures remain explicit at the API edge.
  available.push('conversation.send');
  if (conversation?.canCreate) available.push('conversation.create');
  if (typeof services('uiWorkspace')?.openSession === 'function')
    available.push('conversation.open');
  if (typeof services('sessions')?.binding === 'function')
    available.push('conversation.references.insert');
  if (typeof services('uiConversation')?.userText?.register === 'function')
    available.push('conversation.references.render');
  if (typeof services('sidebarRight')?.openResource === 'function')
    available.push('navigation.document.open');
  if (typeof services('sidebarRightTabs')?.register === 'function')
    available.push('navigation.deepLink.register');
  if (
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    typeof document !== 'undefined'
  )
    available.push('files.export.save');
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function')
    available.push('clipboard.write');
  // DSH server registers this endpoint; the account plugin may still be absent,
  // in which case the API safely resolves to an anonymous user.
  available.push('identity.current.read');
  return resolveAdapterCapabilities(
    {
      ...adapterDeclaration,
      capabilities: adapterDeclaration.capabilities as HostCapability[],
      contractVersion: ADAPTER_CONTRACT_VERSION,
    },
    available,
  );
}

/**
 * Open one document in the right Sidebar, with the Space panel as a fallback
 * when the conversation is not on screen and the Sidebar cannot navigate.
 * @param {object} ctx - client root context.
 * @param {string} docId - document to open.
 * @returns {boolean} whether a navigation was started.
 */
/** Reveal the CoSpace page in the main panel; the page follows the shared store. */
function selectSpacesPanel(ctx: DshContext): void {
  try {
    const layout = ctx.get?.('layout');
    layout?.selectPanel?.('spaces');
  } catch {
    /* Navigation is best effort. */
  }
}

function openSpaceDocument(ctx: DshContext, docId: string): boolean {
  if (typeof docId !== 'string' || docId === '') return false;
  try {
    const sidebar = ctx.sidebarRight;
    if (typeof sidebar?.openResource !== 'function') return false;
    sidebar.openResource(dshSpaceResourceFor(docId));
    return true;
  } catch {
    const layout = ctx.get?.('layout');
    if (!layout?.selectPanel) return false;
    try {
      layout.selectPanel('spaces');
      return true;
    } catch {
      return false;
    }
  }
}

export function apply(ctx: DshContext): void {
  const t = ctx.locale.bind(NS);
  // The bundle's stylesheet belongs to the plugin scope, so a reload removes it.
  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {};
    const style = document.createElement('style');
    style.dataset.cospace = 'theme';
    style.textContent = typeof __COSPACE_CSS__ === 'undefined' ? '' : __COSPACE_CSS__;
    document.head.append(style);
    return () => style.remove();
  }, 'dsh-space: theme styles');
  const sendBridge = createSendBridge(ctx);
  const capabilities = resolveDshCapabilities(ctx, sendBridge);
  const service = (name: ServiceName) => directService(ctx, name);
  const documents = createDocumentCache(() => request('listDocuments'));
  const picker = createDocumentPicker();
  const insertDocuments = createDocumentInserter({
    service,
    invalidate: () => documents.invalidate(),
  });
  const mainDocument = createMainDocumentStore();
  const adapter: SpaceAdapter = {
    diagnostics: { host: 'dsh', version: adapterDeclaration.version },
    reviewApi: createReviewApi({ request: api, subscribeChanges: subscribeDocumentChanges }),
    capabilities,
    conversation: sendBridge,
    // The review page gates its "let the Agent draft/review" actions on this
    // object; native tools register synchronously at activation, so readiness
    // is a static capability rather than a probed state.
    prompts: { mcpReady: true },
    identity: { getCurrentUser: () => api('getUser', { locale: ctx.locale.getSnapshot().active }) },
    files: { saveExport: async (file) => saveExport(file) },
    clipboard: { writeText: (text: string) => navigator.clipboard.writeText(text) },
    // The profile lives on this machine, so the host process can convert an
    // old-layout database in place. A browser profile has no equivalent and
    // leaves this undefined.
    runtime: { repairStorage: () => request('repairStorage', {}) },
    navigation: {
      openDocument: (docId: string) => {
        openSpaceDocument(ctx, docId);
      },
      createDocumentLink: dshSpaceResourceFor,
      parseDocumentLink: (address: string) => documentIdFromDshResource(address),
      getDocumentId: () => mainDocument.get(),
      setDocumentId: (docId: string | null) => {
        mainDocument.set(docId);
        selectSpacesPanel(ctx);
      },
      subscribeDocumentId: (listener: () => void) => mainDocument.subscribe(listener),
      openDocumentInPage: (docId: string) => {
        mainDocument.set(docId);
        selectSpacesPanel(ctx);
      },
    },
  };
  registerSpaceToolViews(ctx, adapter);
  registerSpaceTabMenu(ctx, adapter);
  ctx.inject(['actionCards'], (scope) => {
    const cards = scope.actionCards;
    // Without the card UI the kind stays host-only and cards fall back to their
    // dismiss-only frame.
    if (!cards || typeof cards.register !== 'function') return;
    scope.effect(
      () =>
        cards.register({
          action: REVIEW_CARD_ACTION,
          locale: NS,
          Body: createReviewCardBody({ adapter, t }),
        }),
      'dsh-space: review card body',
    );
  });
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-space: dictionaries');
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      { name: 'main', key: 'spaces', locale: NS },
      function SpaceMain({
        t: translate,
      }: {
        t: (key: string, vars?: Record<string, unknown>) => string;
      }) {
        const current = ctx.uiSession?.adapter?.current;
        const state = useSyncExternalStore(
          current?.subscribe || (() => () => {}),
          current?.getSnapshot || (() => null),
          () => null,
        );
        return (
          <SpaceApp
            t={translate}
            adapter={{
              ...adapter,
              conversation: {
                ...sendBridge,
                current: state?.key ? { id: state.key } : null,
                canCreate:
                  sendBridge.canCreate && capabilities.available.includes('conversation.create'),
              },
            }}
          />
        );
      },
    ),
  );
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: 'spaces', order: 20, label: () => t('panel.label') },
      SpaceIcon,
    ),
  );

  // Sent references stay protocol text; this rule turns each complete token into
  // one document card instead of leaving `space:<docId>` in the bubble.
  ctx.effect(() => {
    // The registry method reads its own `this`, so it must be called on the
    // registry rather than through a detached reference.
    const userText = ctx.uiConversation?.userText;
    if (typeof userText?.register !== 'function') return;
    return userText.register({
      id: 'space-document',
      order: 40,
      match: (text: string, from: number) => matchSpaceReference(text, from),
    });
  }, 'dsh-space: reference text rule');
  ctx.slots.inject('conversation.user.text.node', () =>
    ctx.slots.register(
      {
        name: 'conversation.user.text.node',
        key: 'space-document',
        priority: 100,
        locale: NS,
        inject: () => ({ adapter }),
      },
      SpaceDocumentReference,
    ),
  );

  // One resource tab type per document; the persisted address is the document
  // identity, so a reload restores the same document rather than a blank page.
  ctx.effect(() => {
    // Same receiver rule as the user-text rule above.
    const tabs = ctx.sidebarRightTabs;
    if (typeof tabs?.register !== 'function') return;
    return tabs.register({
      id: SIDEBAR_ID,
      kind: SIDEBAR_KIND,
      patterns: [SIDEBAR_PATTERN],
      priority: 'extension',
      multiple: true,
      keepMounted: true,
      canOpen: (address: string) => adapter.navigation?.parseDocumentLink?.(address) !== null,
      title: (address: string) =>
        documentTitle(adapter.navigation?.parseDocumentLink?.(address) ?? null, api) ||
        t('sidebar.title'),
    });
  }, 'dsh-space: sidebar document type');
  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: SIDEBAR_ID,
        locale: NS,
        inject: () => ({ adapter }),
      },
      function DshSpaceSidebarDocument(props: React.ComponentProps<typeof SpaceSidebarDocument>) {
        const current = ctx.uiSession?.adapter?.current;
        const state = useSyncExternalStore(
          current?.subscribe || (() => () => {}),
          current?.getSnapshot || (() => null),
          () => null,
        );
        const bridge = {
          ...adapter,
          conversation: { ...sendBridge, current: state?.key ? { id: state.key } : null },
        };
        return <SpaceSidebarDocument {...props} adapter={bridge} />;
      },
    ),
  );
  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: SIDEBAR_ID,
        locale: NS,
        inject: () => ({ adapter }),
      },
      DshSpaceSidebarTitle,
    ),
  );

  // One overlay owns the picker; the /space command only opens it for a Session.
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: SIDEBAR_ID,
        order: 60,
        locale: NS,
        inject: () => ({ picker, documents, insertDocuments }),
      },
      SpaceDocumentPicker,
    ),
  );

  ctx.inject(['inputTriggers'], (scope) => {
    scope.effect(() => {
      const inputTriggers = scope.inputTriggers;
      if (!inputTriggers) return;
      return inputTriggers.registerSource({
        trigger: '@',
        name: REFERENCE_SOURCE,
        order: 10,
        warm: () => {
          void documents.load().catch(() => {});
        },
        candidates: async (_session: unknown, req: { query: string }) => {
          let list;
          try {
            list = await documents.load();
          } catch {
            return [];
          }
          return filterDocuments(list, req.query).map(documentCandidate);
        },
        onPick: (pick: { candidate: { value?: unknown; name?: unknown; label?: string } }) => {
          const id = pick.candidate.value ?? pick.candidate.name;
          if (typeof id !== 'string' || id === '') return undefined;
          return { insert: referenceInsertFor({ id, title: pick.candidate.label }) };
        },
        // A click on the draft chip opens the same document view before sending.
        openReference: (_session: unknown, reference: { ref?: string } | null | undefined) => {
          const docId = documentIdFromReference(reference?.ref ?? '');
          return docId === null ? false : openSpaceDocument(ctx, docId);
        },
        codec: { clipboardText: (ref: string) => ref, serialize: async (ref: string) => ref },
      });
    }, 'dsh-space: reference source');
  });
  ctx.inject(['commandUi', 'sessions'], (scope) => {
    scope.effect(() => {
      const commandUi = scope.commandUi;
      const sessions = scope.sessions;
      if (!commandUi || !sessions) return;
      return commandUi.register({
        name: 'space',
        label: () => t('command.label'),
        description: () => t('command.description'),
        icon: SpaceIcon,
        available: (session: { sessionId: string }) => !!sessions.binding(session.sessionId),
        ui: {
          kind: 'action',
          run: (session: { sessionId: string }) => {
            picker.open(session.sessionId);
          },
        },
      });
    }, 'dsh-space: composer action');
  });
}
