declare module '*.css' {
  const css: string;
  export default css;
}

declare module '*.png' {
  const url: string;
  export default url;
}

declare module '*.svg' {
  const url: string;
  export default url;
}

declare const __COSPACE_CSS__: string | undefined;
