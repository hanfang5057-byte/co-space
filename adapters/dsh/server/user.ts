/**
 * Read the signed-in DeepSeek account for comment attribution.
 *
 * Only fields the Platform already exposes to the account UI are returned:
 * display name, avatar URL, and whether a grant is stored. Tokens, contact
 * details, and device identifiers stay on the Host. Failures degrade to
 * `null`; comment cards then use their localized fallback author.
 */

import manifest from '../package.json' with { type: 'json' };

const CACHE_MS = 60_000;
// The account call is made by this plugin's own client surface, so its package
// version identifies the caller instead of a stale frozen constant.
const CLIENT_VERSION = manifest.version;
// Only reached when a direct caller supplies no language; the shipped client
// always sends the active UI locale.
const DEFAULT_LOCALE = 'zh';
interface AccountClient {
  getState: () => Promise<{ status: string }>;
  getProfile: (input: {
    version: string;
    locale: string;
    timezoneOffsetSeconds: number;
  }) => Promise<unknown>;
}
interface UserContext {
  get?: (name: string) => unknown;
}
interface UserOptions {
  version?: string;
  locale?: string;
}
interface CachedUser {
  at: number;
  language: string;
  value: { signedIn: true; name: string | null; avatarUrl: string | null } | null;
}

const safeAvatarUrl = (value: unknown): string | null =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;

// Only the primary subtag reaches the Platform (`zh-CN` and `zh_CN` are the
// same language), so normalizing here also keeps the cache key honest.
const normalizeLocale = (value: unknown): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text === '' ? DEFAULT_LOCALE : (text.split(/[-_]/)[0]?.toLowerCase() ?? DEFAULT_LOCALE);
};

/**
 * Build a cached account reader.
 * @param {object} ctx - Host plugin context.
 * @param {object} [options] - Overrides for tests and unusual host builds.
 * @param {string} [options.version] - Account client version sent to the Platform.
 * @param {string} [options.locale] - Language used when a caller supplies none.
 * @returns {(locale?: string, peer?: object) => Promise<{signedIn: boolean, name: string|null, avatarUrl: string|null}|null>} reader.
 */
export function createUserResolver(ctx: UserContext, options: UserOptions = {}) {
  const version = options.version ?? CLIENT_VERSION;
  const fallbackLocale = options.locale ?? DEFAULT_LOCALE;
  // The Platform localizes its profile payload per language, so a cached value
  // is only reusable for the language it was read with.
  let cached: CachedUser | null = null;

  return async function currentUser(locale?: string, peer?: unknown) {
    // The Host fixes a Peer's identity when it creates the connection and no
    // wire field can set it, so only the local owner may read the owner's
    // profile. A carrier without host admission passes no peer and keeps the
    // previous behaviour.
    const principal =
      peer !== null && typeof peer === 'object' && 'principal' in peer ? peer.principal : undefined;
    if (
      principal !== undefined &&
      (principal === null ||
        typeof principal !== 'object' ||
        !('kind' in principal) ||
        principal.kind !== 'owner')
    )
      return null;

    const language = normalizeLocale(locale ?? fallbackLocale);
    if (cached && cached.language === language && Date.now() - cached.at < CACHE_MS) {
      return cached.value;
    }

    const accountValue = typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : undefined;
    const account =
      accountValue !== null && typeof accountValue === 'object'
        ? (accountValue as Partial<AccountClient>)
        : undefined;
    if (
      !account ||
      typeof account.getState !== 'function' ||
      typeof account.getProfile !== 'function'
    ) {
      return null;
    }

    let state: { status: string } | undefined;
    try {
      state = await account.getState();
    } catch {
      return null;
    }
    if (state?.status !== 'credential-stored') {
      cached = { at: Date.now(), language, value: null };
      return null;
    }

    let profile: unknown = null;
    try {
      profile = await account.getProfile({
        version,
        locale: language,
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      });
    } catch {
      // A stored grant still means the user is signed in even when the profile
      // request is offline. The card can show the generic DeepSeek label.
    }

    const fields =
      profile !== null && typeof profile === 'object'
        ? (profile as { status?: unknown; value?: { name?: unknown; avatarUrl?: unknown } })
        : {};
    const value: NonNullable<CachedUser['value']> = {
      signedIn: true,
      name:
        fields.status === 'ready' &&
        typeof fields.value?.name === 'string' &&
        fields.value.name.trim()
          ? fields.value.name.trim()
          : null,
      avatarUrl: fields.status === 'ready' ? safeAvatarUrl(fields.value?.avatarUrl) : null,
    };
    cached = { at: Date.now(), language, value };
    return value;
  };
}
