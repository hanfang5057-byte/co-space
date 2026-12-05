import { createHostApi } from '../../packages/host-api/src/index.js';
import { createServices } from './node-services.js';

export function createTestHostApi({ home, ...options }) {
  const services = createServices(home);
  const api = createHostApi({ ...options, ...services });
  let closed = false;
  return { ...api, close() { if (closed) return; closed = true; api.close(); services.collaboration.close(); services.space.close(); } };
}
