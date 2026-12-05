/** Dismissal state for the plugin-behind notice, scoped to one version pair. */
export const pluginBehindPair = status => `${status?.version || ''}|${status?.expectedVersion || ''}`;

const storageKey = pair => `cospace.plugin-behind.${pair}`;

export function isPluginBehindDismissed(storage, status) {
  try { return storage?.getItem(storageKey(pluginBehindPair(status))) === '1'; } catch { return false; }
}

export function dismissPluginBehind(storage, status) {
  try { storage?.setItem(storageKey(pluginBehindPair(status)), '1'); return true; } catch { return false; }
}
