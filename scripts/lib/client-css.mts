import { strict as assert } from 'node:assert';

/**
 * Guard the stylesheet the client build bakes into its module-loader wrapper.
 *
 * The client appends that string inside a plugin-scoped `<style>`, so an empty
 * value ships a panel with no styles and no error: the build stays green, the
 * package check passes, and the user meets a blank CoSpace pane. The build and
 * the package check both read this module so they cannot disagree about what a
 * usable stylesheet is.
 */

/** Constant the client build bakes its bundled stylesheet into. */
export const CLIENT_CSS_CONSTANT = '__COSPACE_CSS__';

/**
 * Root selectors the bundled stylesheet must carry. Every rule is scoped under
 * the theme root or the workspace root, so a stylesheet without them is the
 * wrong file even when it is not empty.
 */
export const REQUIRED_CLIENT_SELECTORS = ['.cospace-theme', '.space-app'] as const;

/** The stylesheet literal baked into one client bundle; `null` when it is absent. */
export function readClientCss(bundle: string): string | null {
  const literal = new RegExp(`const ${CLIENT_CSS_CONSTANT}=("(?:[^"\\\\]|\\\\.)*")`).exec(
    bundle,
  )?.[1];
  if (literal === undefined) return null;
  try {
    const value: unknown = JSON.parse(literal);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Why one client bundle's stylesheet is unusable. An empty list means the
 * stylesheet is non-empty and carries every required root selector; the byte
 * size is deliberately not checked, so an ordinary style edit never fails it.
 */
export function clientCssProblems(bundle: string): string[] {
  const css = readClientCss(bundle);
  if (css === null) return [`no ${CLIENT_CSS_CONSTANT} string literal`];
  if (css.trim() === '') return [`${CLIENT_CSS_CONSTANT} is empty`];
  return REQUIRED_CLIENT_SELECTORS.filter((selector) => !css.includes(selector)).map(
    (selector) => `missing selector ${selector}`,
  );
}

/**
 * Return the stylesheet esbuild produced for one client entry, or fail the build.
 *
 * Without this the build happily wrote `__COSPACE_CSS__=""` when the entry no
 * longer produced CSS, which is exactly how the panel lost its styles silently.
 */
export function requireClientCss(css: string | undefined, entry: string): string {
  if (css === undefined || css.trim() === '')
    assert.fail(
      `${entry}: esbuild produced no stylesheet output, so the client would inject an empty <style> and CoSpace would render unstyled. Check that the entry imports its CSS.`,
    );
  return css;
}
