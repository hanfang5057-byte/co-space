import { safeErrorCode } from '../../diagnostics/src/index.ts';
/** Client locale namespace shared by the Space panel and its composer surfaces. */
import enCatalog from '../../locales/review/en.json' with { type: 'json' };
import zhCatalog from '../../locales/review/zh.json' with { type: 'json' };

export const NS = 'space';

export const en = enCatalog;
export const zh = zhCatalog;

/** Domain codes with a localized text; other server messages stay verbatim. */
const ERROR_KEYS = {
  EXTENSION_OPERATION_FAILED: 'error.genericAction',
  REQUEST_FAILED: 'error.requestFailed',
  LIMIT_EXCEEDED: 'error.limitExceeded',
  METHOD_NOT_FOUND: 'error.methodNotFound',
  HOST_OUTDATED: 'error.hostOutdated',
  SESSION_UNAVAILABLE: 'error.sessionUnavailable',
  UNAUTHORIZED: 'error.unauthorized',
  FORBIDDEN: 'error.forbidden',
  UNAVAILABLE: 'error.unavailable',
  SEND_TARGET_UNAVAILABLE: 'send.createUnavailable',
  EDIT_REQUIRES_UNANNOTATED_DOCUMENT: 'edit.unavailable',
  INVALID_INPUT: 'edit.titleEmpty',
  TITLE_TOO_LONG: 'edit.titleTooLong',
  TITLE_INVALID: 'edit.titleInvalid',
  VERSION_CONFLICT: 'edit.versionConflict',
  UNSUPPORTED_SCHEMA: 'error.storageCorrupt',
  IMAGE_UNSUPPORTED: 'image.errorUnsupported',
  IMAGE_TOO_LARGE: 'image.errorTooLarge',
  IMAGE_INVALID: 'image.errorInvalid',
  IMAGE_FETCH_FAILED: 'image.errorFetchFailed',
  IMAGE_FETCH_UNAVAILABLE: 'image.errorFetchUnavailable',
  IMAGE_STORAGE_UNAVAILABLE: 'image.errorStorageUnavailable',
};

const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

/**
 * Fill `{name}` placeholders for the fallback translator used outside a locale seat.
 * @param {Record<string, string>} dict - dictionary that owns the key.
 * @param {string} key - dictionary key.
 * @param {Record<string, unknown>} [vars] - placeholder values.
 * @returns {string} translated template with its placeholders filled.
 */
export function translate(
  dict: Record<string, string>,
  key: string,
  vars: Record<string, unknown> = {},
): string {
  const template = dict[key] ?? key;
  if (vars === undefined) return template;
  return template.replace(PLACEHOLDER, (match: string, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

/**
 * Render an error for the panel, keeping server diagnostics when no localized code exists.
 * @param {unknown} error - thrown value carrying an optional `code`.
 * @param {(key: string, vars?: Record<string, unknown>) => string} t - bound translator.
 * @returns {string} localized error text.
 */
export function errorText(
  error: unknown,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const candidate = error as { code?: unknown; requestId?: unknown } | null;
  const code = candidate?.code;
  const key = typeof code === 'string' ? (ERROR_KEYS as Record<string, string>)[code] : undefined;
  const message =
    key !== undefined ? t(key) : t('error.generic', { message: t('error.genericAction') });
  const safeCode = code ? safeErrorCode({ code }) : null;
  const requestId =
    typeof candidate?.requestId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      candidate.requestId,
    )
      ? candidate.requestId
      : null;
  return `${message}${safeCode ? ` (${safeCode})` : ''}${requestId ? ` · ${requestId}` : ''}`;
}

/** Fallback translator keeps the panel renderable outside a locale seat, as in the DOM smoke test. */
export const defaultT = (key: string, vars?: Record<string, string | number>) =>
  translate(zh, key, vars);

export type Translator = (key: string, vars?: Record<string, string | number>) => string;

export const errorHasCode = (value: unknown, code: string): boolean =>
  typeof value === 'object' &&
  value !== null &&
  'code' in value &&
  Reflect.get(value, 'code') === code;
