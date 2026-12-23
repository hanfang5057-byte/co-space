import { Plugin } from '@milkdown/kit/prose/state';
import { addRowAfter, goToNextCell, isInTable } from '@milkdown/kit/prose/tables';

export function editorInput(
  onUpdate: () => void,
  onFlatten: () => void,
  onInput: (composing?: boolean) => void,
) {
  return new Plugin({
    view: () => ({
      update(view, previous) {
        if (view.state.doc !== previous.doc) onInput();
        onUpdate();
      },
    }),
    props: {
      handleDOMEvents: {
        input() {
          onInput();
          return false;
        },
        compositionstart() {
          onInput(true);
          return false;
        },
        compositionend() {
          onInput(false);
          return false;
        },
        keydown(view, e) {
          if (
            e.key !== 'Tab' ||
            e.shiftKey ||
            e.altKey ||
            e.ctrlKey ||
            e.metaKey ||
            e.isComposing ||
            view.composing
          )
            return false;
          const { state } = view;
          if (!state.selection.empty || !isInTable(state) || goToNextCell(1)(state)) return false;
          if (!addRowAfter(state, view.dispatch)) return false;
          e.preventDefault();
          goToNextCell(1)(view.state, view.dispatch);
          return true;
        },
      },
      // A Markdown table cannot encode spans. Rewrite just those tables inside
      // an inert template, leaving all surrounding content to the normal parser.
      transformPastedHTML(html) {
        if (!/\b(?:colspan|rowspan)\s*=/i.test(html)) return html;
        const template = document.createElement('template');
        template.innerHTML = html;
        let changed = false;
        for (const table of [...template.content.querySelectorAll('table')].reverse()) {
          if (
            !Array.from(table.rows).some((row) =>
              Array.from(row.cells).some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1),
            )
          )
            continue;
          const text = document.createElement('p');
          for (const row of table.rows) {
            if (text.childNodes.length) text.append(document.createElement('br'));
            text.append(Array.from(row.cells, (cell) => cell.textContent.trim()).join(' | '));
          }
          table.replaceWith(text);
          changed = true;
        }
        if (!changed) return html;
        onFlatten();
        return template.innerHTML;
      },
    },
  });
}
