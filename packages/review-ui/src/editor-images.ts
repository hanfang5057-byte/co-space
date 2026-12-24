import { Plugin } from '@milkdown/kit/prose/state';
import type { EditorView, NodeView } from '@milkdown/kit/prose/view';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { parseImageAssetReference } from '@cospace/adapter-contract';
import type { ImageAssetClient } from './image-assets.ts';
import { errorText } from './locale.ts';
import type { Translator } from './locale.ts';

type ReportError = (message: string) => void;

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

/** Convert network image tags in rich HTML to local references before pasting. */
async function localizePastedHtml(
  html: string,
  client: ImageAssetClient,
  t: Translator,
  report: ReportError,
): Promise<string> {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const image of Array.from(template.content.querySelectorAll('img'))) {
    const source = image.getAttribute('src') ?? '';
    if (parseImageAssetReference(source)) continue;
    if (!/^https?:\/\//i.test(source)) {
      image.replaceWith(image.alt);
      continue;
    }
    try {
      const asset = await client.importRemote(source);
      image.setAttribute('src', asset.ref);
    } catch (error) {
      report(errorText(error, t));
      image.replaceWith(image.alt);
    }
  }
  return template.innerHTML;
}

function insertImage(view: EditorView, reference: string) {
  if (view.isDestroyed) return;
  const type = view.state.schema.nodes.image;
  if (!type) return;
  const node = type.create({ src: reference, alt: '', title: '' });
  view.dispatch(view.state.tr.replaceSelectionWith(node, false).scrollIntoView());
}

async function importFiles(
  view: EditorView,
  files: File[],
  client: ImageAssetClient | null,
  t: Translator,
  report: ReportError,
) {
  if (!client) return;
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const asset = await client.saveBytes(bytes, file.name || undefined);
      insertImage(view, asset.ref);
    } catch (error) {
      report(errorText(error, t));
    }
  }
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
) {
  return new Plugin({
    props: {
      nodeViews: {
        image(node, view, getPos) {
          return createImageView(node, view, getPos, client, t);
        },
      },
      handleDOMEvents: {
        dragover(_view, event) {
          if (!client || !Array.from(event.dataTransfer?.types ?? []).includes('Files'))
            return false;
          event.preventDefault();
          return true;
        },
        drop(view, event) {
          if (view.composing || !client) return false;
          const files = event.dataTransfer ? clipboardImageFiles(event.dataTransfer) : [];
          if (files.length === 0) return false;
          event.preventDefault();
          if (view.state.selection.$from.parent.type.spec.code) return true;
          void importFiles(view, files, client, t, report);
          return true;
        },
        paste(view, event) {
          if (view.composing) return false;
          const data = event.clipboardData;
          if (!data || !client) return false;
          const files = clipboardImageFiles(data);
          if (files.length > 0) {
            event.preventDefault();
            if (view.state.selection.$from.parent.type.spec.code) return true;
            void importFiles(view, files, client, t, report);
            return true;
          }
          const html = data.getData('text/html');
          if (!html) return false;
          const probe = document.createElement('template');
          probe.innerHTML = html;
          if (!probe.content.querySelector('img')) return false;
          event.preventDefault();
          void localizePastedHtml(html, client, t, report).then((localized) => {
            if (!view.isDestroyed) view.pasteHTML(localized, event);
          });
          return true;
        },
      },
    },
  });
}

export { importFiles as importImageFiles };
