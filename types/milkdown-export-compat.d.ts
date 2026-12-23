import type { SliceType, Ctx } from '@milkdown/ctx';
import type { EditorView, Plugin } from '@milkdown/prose';
import type { Parser } from '@milkdown/transformer';

declare module '@milkdown/core' {
  export const nodeViewCtx: SliceType<
    [string, import('@milkdown/kit/prose/view').NodeViewConstructor][],
    'nodeView'
  >;
  export const editorViewCtx: SliceType<EditorView, 'editorView'>;
  export const parserCtx: SliceType<Parser, 'parser'>;
}

declare module '@milkdown/utils' {
  export function $prose(
    prose: (ctx: Ctx) => Plugin,
  ): import('@milkdown/ctx').MilkdownPlugin & { prose: Plugin };
}

declare module '@milkdown/crepe/builder' {
  export class CrepeBuilder {
    constructor(config?: { root?: Node | string | null; defaultValue?: string });
    readonly editor: import('@milkdown/kit/core').Editor;
    addFeature(feature: unknown, config?: unknown): this;
    setReadonly(value: boolean): this;
    getMarkdown(): string;
    create(): Promise<import('@milkdown/kit/core').Editor>;
    destroy(): Promise<import('@milkdown/kit/core').Editor>;
    on(listener: (api: import('@milkdown/kit/plugin/listener').ListenerManager) => void): this;
  }
}

export {};

declare module '@milkdown/kit/ctx' {
  export type { Ctx } from '@milkdown/ctx';
}
declare module '@milkdown/core' {
  export const commandsCtx: SliceType<
    { call(key: unknown, payload?: unknown): boolean },
    'commands'
  >;
}
declare module '@milkdown/kit/preset/commonmark' {
  export const linkSchema: {
    readonly key: SliceType<(ctx: Ctx) => import('@milkdown/kit/prose/model').MarkSpec, 'link'>;
  };
  export const addBlockTypeCommand: { readonly key: unknown };
}
declare module '@milkdown/kit/preset/gfm' {
  export function createTable(
    ctx: Ctx,
    rows: number,
    columns: number,
  ): import('@milkdown/kit/prose/model').Node;
}
