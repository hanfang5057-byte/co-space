import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const native = require(path.join(root, 'bindings/node/test-native', `${process.platform}-${process.arch}`, 'cospace.node'));
const { createServices: createNativeServices } = require(path.join(root, 'bindings/node/js/services.cjs'));

export function createServices(home, options) {
  return createNativeServices(native, home, options);
}

export class SpaceService {
  constructor(home, options) {
    this.home = path.resolve(home);
    this.services = createServices(this.home, options);
    Object.assign(this, this.services.space);
  }
  close() { this.services.space.close(); }
}

export class CollaborationStore {
  constructor(home, options) {
    this.services = createServices(path.resolve(home), options);
    Object.assign(this, this.services.collaboration);
    this.close = () => this.services.space.close();
  }
}

export function documentFromMarkdown(text) {
  if (typeof text !== 'string') throw Object.assign(new Error('text must be a string'), { code: 'INVALID_INPUT' });
  return text;
}
