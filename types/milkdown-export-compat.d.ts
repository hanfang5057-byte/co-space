import type { SliceType, Ctx } from '@milkdown/ctx';
import type { EditorView, Plugin } from '@milkdown/prose';
import type { Parser } from '@milkdown/transformer';

declare module '@milkdown/core' {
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
