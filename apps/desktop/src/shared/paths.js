import path from 'node:path';
import { homedir } from 'node:os';

export function resolveWebHome(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return path.resolve(env.COSPACE_DESKTOP_HOME || path.join(home, '.cospace', 'desktop'));
}
