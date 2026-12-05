/** Protocol and data compatibility decide whether the workspace may operate. */
export function serviceCompatibilityState(status, pluginBehindDismissed = false) {
  const protocolBlocked = Boolean(status?.protocolBlocked || status?.relation === 'incompatible-protocol');
  const dataLayoutBlocked = Boolean(status?.dataLayoutBlocked || status?.relation === 'incompatible-data');
  return {
    protocolBlocked,
    dataLayoutBlocked,
    blocked: protocolBlocked || dataLayoutBlocked,
    pluginBehind: Boolean(status?.pluginBehind && !protocolBlocked && !dataLayoutBlocked && !pluginBehindDismissed),
  };
}
