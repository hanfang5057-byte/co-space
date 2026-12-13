/**
 * The only host globals the review kernel may use.
 *
 * The workspace shares one TypeScript configuration with DOM, Node and Chrome
 * types enabled, so a DOM call inside the kernel would compile. This file is the
 * kernel's own configuration: everything not declared here (document, window,
 * fetch, timers) is a type error, and the boundary script rejects the imports
 * that would smuggle those capabilities in.
 */
declare function structuredClone<T>(value: T): T;

// Ambient global bindings must be declared with `var`; `const` would conflict with
// the DOM declaration that the workspace-wide program also sees.
/* eslint-disable no-var */
declare var crypto:
  | {
      getRandomValues?<T extends ArrayBufferView>(array: T): T;
    }
  | undefined;

/** Only used in transport signatures that the kernel types but never calls. */
declare interface AbortSignal {
  readonly aborted: boolean;
}
