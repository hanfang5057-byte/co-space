import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorState } from '@milkdown/kit/prose/state';
import type { EditorView, NodeView } from '@milkdown/kit/prose/view';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { parseImageAssetReference } from '@cospace/adapter-contract';
import type { ImageAssetClient } from './image-assets.ts';
import { errorText } from './locale.ts';
import { pendingSelectionAt, textSelectionAt } from './editor-selection.ts';
import type { Translator } from './locale.ts';

type ReportError = (message: string) => void;
type TrackPending = (task: Promise<void>) => void;

interface PendingInsertion {
  id: number;
  from: number;
  to: number;
  collapsed: boolean;
}
interface PendingAction {
  type: 'add' | 'remove';
  entry?: PendingInsertion;
  id?: number;
}
const pendingImagesKey = new PluginKey<PendingInsertion[]>('spacePendingImageInsertions');
/** Identifies the pending entry whose synchronous rich-HTML paste is dispatching. */
let insertingOrderId: number | null = null;

function clipboardImageFiles(data: DataTransfer): File[] {
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0 && data.files)
    for (const file of Array.from(data.files)) if (file.type.startsWith('image/')) files.push(file);
  return files;
}

/**
 * Validate the original target before any asynchronous work starts. The probe
 * transaction is never dispatched; it only lets the schema judge the target.
 */
function canInsertImagesAt(state: EditorState, from: number, to: number): boolean {
  if (from < 0 || to < from || to > state.doc.content.size) return false;
  const type = state.schema.nodes.image;
  if (!type) return false;
  try {
    const probe = type.create({ src: 'assets/0000000000000000.png', alt: '', title: '' });
    const transaction = state.tr.replaceWith(from, to, probe);
    if (!transaction.docChanged) return false;
    transaction.doc.check();
    return true;
  } catch {
    return false;
  }
}

/**
 * Add an insertion anchor tracked by a ProseMirror plugin state field. Every
 * later transaction maps a collapsed anchor, while edits to a selected range
 * cancel it because the original user intent can no longer be applied exactly.
 */
function beginPendingInsertion(view: EditorView, from: number, to: number): number {
  const id = nextPendingImageId++;
  const entry: PendingInsertion = { id, from, to, collapsed: from === to };
  view.dispatch(
    view.state.tr.setMeta(pendingImagesKey, { type: 'add', entry } satisfies PendingAction),
  );
  return id;
}

function removePendingInsertion(view: EditorView, id: number): void {
  if (view.isDestroyed) return;
  view.dispatch(
    view.state.tr.setMeta(pendingImagesKey, { type: 'remove', id } satisfies PendingAction),
  );
}

let nextPendingImageId = 0;

function pendingInsertion(view: EditorView, id: number): PendingInsertion | undefined {
  return pendingImagesKey.getState(view.state)?.find((entry) => entry.id === id);
}

async function importFiles(
  view: EditorView,
  files: File[],
  client: ImageAssetClient | null,
  t: Translator,
  report: ReportError,
  target?: {
    from: number;
    to: number;
    doc?: EditorState['doc'];
    view?: EditorView;
  },
): Promise<void> {
  if (!client || view.isDestroyed) return;
  if ((target?.view && target.view !== view) || (target?.doc && target.doc !== view.state.doc)) {
    report(t('image.importCanceled'));
    return;
  }
  const from = target?.from ?? view.state.selection.from;
  const to = target?.to ?? view.state.selection.to;
  if (!canInsertImagesAt(view.state, from, to)) {
    report(t('image.cannotInsertHere'));
    return;
  }
  const id = beginPendingInsertion(view, from, to);
  const references: string[] = [];
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (view.isDestroyed) return;
      const asset = await client.saveBytes(bytes, file.name || undefined);
      references.push(asset.ref);
    } catch (error) {
      if (!view.isDestroyed) report(errorText(error, t));
    }
  }
  if (view.isDestroyed) return;
  if (references.length === 0) {
    removePendingInsertion(view, id);
    return;
  }
  const pending = pendingInsertion(view, id);
  if (!pending) {
    report(t('image.importCanceled'));
    return;
  }
  const type = view.state.schema.nodes.image;
  if (!type) {
    removePendingInsertion(view, id);
    report(t('image.errorInvalid'));
    return;
  }
  const images = references.map((ref) => type.create({ src: ref, alt: '', title: '' }));
  try {
    view.dispatch(
      view.state.tr
        .replaceWith(pending.from, pending.to, images)
        .setMeta(pendingImagesKey, { type: 'remove', id } satisfies PendingAction)
        .scrollIntoView(),
    );
  } catch {
    removePendingInsertion(view, id);
    report(t('image.errorInvalid'));
  }
}

function canPasteRichHtmlAt(state: EditorState, from: number, to: number): boolean {
  if (from < 0 || to < from || to > state.doc.content.size) return false;
  if (from === to && state.doc.resolve(from).parent.type.spec.code) return false;
  return true;
}

function mapSelectionAcrossReplacement(
  position: number,
  from: number,
  to: number,
  delta: number,
): number {
  if (position <= from) return position;
  if (position >= to) return position + delta;
  return from;
}

/**
 * Mixed rich-text clipboards can provide both HTML (with surrounding text and
 * inline images) and image File payloads. Save each File once, rewrite its
 * matching image element, then paste the whole localized HTML at the anchored
 * original selection without keeping the interim insertion state in Markdown.
 */
async function importRichHtmlWithFiles(
  view: EditorView,
  files: File[],
  html: string,
  event: ClipboardEvent,
  client: ImageAssetClient,
  t: Translator,
  report: ReportError,
): Promise<void> {
  const originalSelection = view.state.selection;
  if (!canPasteRichHtmlAt(view.state, originalSelection.from, originalSelection.to)) {
    report(t('image.cannotInsertHere'));
    return;
  }
  const id = beginPendingInsertion(view, originalSelection.from, originalSelection.to);
  const template = document.createElement('template');
  template.innerHTML = html;
  const images = Array.from(template.content.querySelectorAll<HTMLImageElement>('img'));
  let fileIndex = 0;
  for (const image of images) {
    if (parseImageAssetReference(image.getAttribute('src') ?? '')) continue;
    const file = files[fileIndex++];
    if (!file) {
      image.replaceWith(image.alt);
      continue;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (view.isDestroyed) return;
      const asset = await client.saveBytes(bytes, file.name || undefined);
      image.setAttribute('src', asset.ref);
    } catch (error) {
      if (!view.isDestroyed) report(errorText(error, t));
      image.replaceWith(image.alt);
    }
  }
  for (; fileIndex < files.length; fileIndex += 1) {
    try {
      const bytes = new Uint8Array(await files[fileIndex]!.arrayBuffer());
      if (view.isDestroyed) return;
      const asset = await client.saveBytes(bytes, files[fileIndex]!.name || undefined);
      const paragraph = document.createElement('p');
      const image = document.createElement('img');
      image.setAttribute('src', asset.ref);
      image.setAttribute('alt', '');
      paragraph.append(image);
      template.content.append(paragraph);
    } catch (error) {
      if (!view.isDestroyed) report(errorText(error, t));
    }
  }
  if (view.isDestroyed) return;
  const pending = pendingInsertion(view, id);
  if (!pending) {
    report(t('image.importCanceled'));
    return;
  }
  const previousSelection = view.state.selection;
  const previousDocSize = view.state.doc.content.size;
  const localSelectionUnchanged =
    previousSelection.from === pending.from && previousSelection.to === pending.to;
  removePendingInsertion(view, id);
  try {
    const targetSelection = pendingSelectionAt(
      view.state.doc,
      originalSelection,
      pending.from,
      pending.to,
    );
    if (!targetSelection) {
      report(t('image.importCanceled'));
      return;
    }
    view.dispatch(view.state.tr.setSelection(targetSelection));
    let pasted = false;
    insertingOrderId = id;
    try {
      pasted = view.pasteHTML(template.innerHTML, event);
    } finally {
      insertingOrderId = null;
    }
    if (!pasted) throw new Error('Paste was rejected');
    const after = view.state;
    if (localSelectionUnchanged || !(previousSelection instanceof TextSelection)) return;
    const delta = after.doc.content.size - previousDocSize;
    const from = mapSelectionAcrossReplacement(
      previousSelection.from,
      pending.from,
      pending.to,
      delta,
    );
    const to = mapSelectionAcrossReplacement(previousSelection.to, pending.from, pending.to, delta);
    const max = after.doc.content.size;
    const safeFrom = Math.max(0, Math.min(max, from));
    const safeTo = Math.max(safeFrom, Math.min(max, to));
    view.dispatch(
      after.tr
        .setSelection(textSelectionAt(after.doc, safeFrom, safeTo))
        .setMeta('addToHistory', false),
    );
  } catch {
    if (!view.isDestroyed) {
      report(t('image.errorInvalid'));
      if (previousSelection instanceof TextSelection) {
        try {
          view.dispatch(
            view.state.tr
              .setSelection(
                textSelectionAt(view.state.doc, previousSelection.from, previousSelection.to),
              )
              .setMeta('addToHistory', false),
          );
        } catch {}
      }
    }
  }
}

function trackImport(
  view: EditorView,
  files: File[],
  client: ImageAssetClient | null,
  t: Translator,
  report: ReportError,
  trackPending: TrackPending | undefined,
  target?: { from: number; to: number },
): void {
  const task = importFiles(view, files, client, t, report, target);
  if (trackPending) trackPending(task);
  else void task;
}

function createImageView(
  initialNode: ProseNode,
  view: EditorView,
  getPos: () => number | undefined,
  client: ImageAssetClient | null,
  t: Translator,
): NodeView {
  let node = initialNode;
  let generation = 0;
  const dom = document.createElement('span');
  dom.className = 'space-asset-image';
  dom.contentEditable = 'false';
  const image = document.createElement('img');
  image.draggable = false;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'space-asset-image-delete';
  remove.textContent = t('image.delete');
  remove.setAttribute('aria-label', t('image.delete'));
  remove.addEventListener('mousedown', (event) => event.preventDefault());
  remove.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const position = getPos();
    if (typeof position !== 'number' || view.isDestroyed) return;
    view.dispatch(view.state.tr.delete(position, position + node.nodeSize));
    view.focus();
  });
  dom.append(image, remove);

  const apply = async () => {
    const current = ++generation;
    const source = String(node.attrs.src ?? '');
    const alt = String(node.attrs.alt ?? '');
    image.alt = alt;
    dom.classList.remove('is-loading', 'is-unavailable');
    if (parseImageAssetReference(source)) {
      if (!client) {
        image.removeAttribute('src');
        image.alt = alt || t('image.unavailable');
        dom.dataset.unavailable = image.alt;
        dom.classList.add('is-unavailable');
        return;
      }
      dom.classList.add('is-loading');
      const url = await client.ensure(source);
      if (current !== generation) return;
      dom.classList.remove('is-loading');
      if (!url) {
        image.removeAttribute('src');
        image.alt = alt || t('image.unavailable');
        dom.dataset.unavailable = image.alt;
        dom.classList.add('is-unavailable');
        return;
      }
      delete dom.dataset.unavailable;
      image.src = url;
      return;
    }
    image.src = source;
  };
  void apply();

  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      void apply();
      return true;
    },
    selectNode() {
      dom.classList.add('is-selected');
    },
    deselectNode() {
      dom.classList.remove('is-selected');
    },
    stopEvent(event) {
      return event.target === remove;
    },
  };
}

/**
 * Local image editing: clipboard images become durable assets before the
 * reference enters Markdown; selecting an image exposes only the delete action.
 */
export function imageAssetsPlugin(
  client: ImageAssetClient | null,
  t: Translator,
  report: ReportError,
  trackPending?: TrackPending,
) {
  return new Plugin<PendingInsertion[]>({
    key: pendingImagesKey,
    state: {
      init: (): PendingInsertion[] => [],
      apply(transaction, value) {
        const action = transaction.getMeta(pendingImagesKey) as PendingAction | undefined;
        let next = value;
        if (action?.type === 'remove') next = next.filter((entry) => entry.id !== action.id);
        if (transaction.docChanged)
          next = next.flatMap((entry) => {
            // Editing the document while a non-empty selection is pending makes
            // the original replacement ambiguous, so cancel rather than guess.
            if (!entry.collapsed) return [];
            // Preserve submission order regardless of which upload finishes
            // first: earlier pending images stay before this insertion, later
            // ones move after it. Ordinary typing keeps the image before text.
            const insertionId =
              action?.type === 'remove' ? action.id : (insertingOrderId ?? undefined);
            const association =
              typeof insertionId === 'number' ? (entry.id < insertionId ? -1 : 1) : -1;
            const mapped = transaction.mapping.mapResult(entry.from, association);
            return mapped.deleted
              ? []
              : [{ ...entry, from: mapped.pos, to: mapped.pos } satisfies PendingInsertion];
          });
        if (action?.type === 'add' && action.entry) next = [...next, action.entry];
        return next;
      },
    },
    props: {
      nodeViews: {
        image(node, view, getPos) {
          return createImageView(node, view, getPos, client, t);
        },
      },
      handleDOMEvents: {
        dragover(_view, event) {
          if (!client || !event.dataTransfer) return false;
          const items = Array.from(event.dataTransfer.items ?? []);
          const image = items.some(
            (item) => item.kind === 'file' && item.type.startsWith('image/'),
          );
          if (items.length > 0) {
            if (!image) return false;
          } else if (!Array.from(event.dataTransfer.types).includes('Files')) {
            return false;
          }
          event.preventDefault();
          return true;
        },
        drop(view, event) {
          if (!client || !event.dataTransfer) return false;
          const files = clipboardImageFiles(event.dataTransfer);
          if (files.length === 0) return false;
          event.preventDefault();
          if (view.composing || view.isDestroyed) return true;
          const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (!coords || !canInsertImagesAt(view.state, coords.pos, coords.pos)) {
            report(t('image.cannotInsertHere'));
            return true;
          }
          trackImport(view, files, client, t, report, trackPending, {
            from: coords.pos,
            to: coords.pos,
          });
          return true;
        },
        paste(view, event) {
          if (view.composing) return false;
          const data = event.clipboardData;
          if (!data || !client) return false;
          const files = clipboardImageFiles(data);
          if (files.length > 0) {
            event.preventDefault();
            if (view.isDestroyed) return true;
            const html = data.getData('text/html');
            if (html) {
              const preview = document.createElement('template');
              preview.innerHTML = html;
              const text = preview.content.cloneNode(true) as DocumentFragment;
              for (const image of Array.from(text.querySelectorAll('img'))) image.remove();
              if ((text.textContent ?? '').trim().length > 0) {
                const task = importRichHtmlWithFiles(view, files, html, event, client, t, report);
                if (trackPending) trackPending(task);
                else void task;
                return true;
              }
            }
            const { from, to } = view.state.selection;
            if (!canInsertImagesAt(view.state, from, to)) {
              report(t('image.cannotInsertHere'));
              return true;
            }
            trackImport(view, files, client, t, report, trackPending, { from, to });
            return true;
          }
          const html = data.getData('text/html');
          if (!html) return false;
          const probe = document.createElement('template');
          probe.innerHTML = html;
          if (
            Array.from(probe.content.querySelectorAll<HTMLImageElement>('img')).some(
              (image) => !parseImageAssetReference(image.getAttribute('src') ?? ''),
            )
          ) {
            // Existing sanitizers keep the image's alt text. Never auto-fetch a
            // network URL from an untrusted rich-text clipboard payload.
            report(t('image.networkNotImported'));
          }
          return false;
        },
      },
    },
  });
}

export { importFiles as importImageFiles };
