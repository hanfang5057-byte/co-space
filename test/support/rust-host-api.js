import { createHostApi } from '../../packages/host-api/src/index.js';
import { createServices } from './rust-services.js';

export function createTestHostApi({ home, ...options }) {
  const services = createServices(home);
  const api = createHostApi({ ...options, ...services });
  return { ...api, close() { api.close(); services.space.close(); } };
}
