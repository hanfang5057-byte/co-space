import desktop from '../package.json' with { type: 'json' };
import { reconcileRustServiceVersion } from './rust-runtime-paths.mjs';

export async function reconcileLocalServiceVersion({ expectedVersion = desktop.version, dataHome } = {}) {
  return reconcileRustServiceVersion({ expectedVersion, dataHome });
}
