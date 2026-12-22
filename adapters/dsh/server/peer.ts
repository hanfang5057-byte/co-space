/**
 * Whether an admitted DSH PeerScope belongs to the local owner.
 *
 * The Host fixes a Peer's principal when it creates the connection. Routes
 * registered with `auth: 'required'` always receive an admitted Peer, so a
 * missing or malformed peer is not an owner.
 */
export function isOwnerPeer(peer: unknown): boolean {
  if (peer === null || typeof peer !== 'object' || !('principal' in peer)) return false;
  const principal = (peer as { principal?: unknown }).principal;
  return (
    principal !== null &&
    typeof principal === 'object' &&
    'kind' in principal &&
    principal.kind === 'owner'
  );
}
