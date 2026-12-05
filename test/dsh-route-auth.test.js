import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { activate } from '../adapters/dsh/index.js';
import { createServices } from './support/node-services.js';

/**
 * Minimal Host context: admission belongs to `webServer.register`, so the
 * harness only records the registration and never supplies `connection`.
 */
function createHarness({ get = () => undefined } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-route-auth-'));
  const routes = [];
  const disposers = [];
  const ctx = {
    get,
    inject: (_deps, callback) => callback(ctx),
    effect: callback => {
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    webServer: {
      register: value => {
        routes.push(value);
        return () => {};
      },
    },
  };
  activate(ctx, {}, () => createServices(home));
  return { routes, route: routes.find(value => value.path === '/cospace-api'), dispose: () => { disposers.reverse().forEach(dispose => dispose?.()); rmSync(home, { recursive: true, force: true }); } };
}

function request(body, headers = {}) {
  return {
    method: 'POST',
    url: '/cospace-api',
    headers,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body));
    },
  };
}

function response() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
}

test('the CoSpace HTTP route delegates admission to the Host with auth required', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const { route, dispose } = createHarness();
  try {
    // The handler answers exactly this path; every other path stays with the Host.
    assert.equal(route.kind, 'exact');
    assert.equal(route.path, '/cospace-api');
    assert.equal(route.auth, 'required');
    assert.equal(typeof route.handler, 'function');
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('the document event stream uses the same required Host admission', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-events-auth-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const { routes, dispose } = createHarness();
  try {
    const route = routes.find(value => value.path === '/cospace-events');
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'required');
    assert.equal(typeof route.handler, 'function');
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('the page session route also requires Host admission', () => {
  const { routes, dispose } = createHarness();
  try {
    const route = routes.find(value => value.path === '/cospace-session');
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'required');
  } finally { dispose(); }
});

test('an admitted request reaches the CoSpace API without the connection service', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-allow-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const { route, dispose } = createHarness();
  try {
    const res = response();
    await route.handler(request({ method: 'listDocuments' }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { result: [] });
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('the handler never re-decides admission the Host already made', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-origin-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const { route, dispose } = createHarness();
  try {
    const res = response();
    // An Origin a same-origin comparison would reject. The Host's `required`
    // admission owns this decision (an https or proxied deployment admits it),
    // so the handler dispatches instead of answering 403 on its own.
    await route.handler(request({ method: 'listDocuments' }, { origin: 'https://space.example', host: '127.0.0.1:3080' }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { result: [] });
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('the admitted Peer decides whose account profile the API may read', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-peer-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const account = {
    async getState() { return { status: 'credential-stored' }; },
    async getProfile() { return { status: 'ready', value: { name: 'Owner', avatarUrl: 'https://example.com/avatar.png' } }; },
  };
  const { route, dispose } = createHarness({ get: name => (name === 'deepseekAccount' ? account : undefined) });
  try {
    // The Host fixes a Peer's identity; the plugin may show the local owner's
    // profile only to that owner.
    const owner = response();
    await route.handler(request({ method: 'getUser', args: { locale: 'en' } }), owner, { principal: { kind: 'owner' } });
    assert.equal(owner.status, 200);
    assert.deepEqual(JSON.parse(owner.body).result, {
      signedIn: true,
      name: 'Owner',
      avatarUrl: 'https://example.com/avatar.png',
    });

    const foreign = response();
    await route.handler(request({ method: 'getUser', args: { locale: 'en' } }), foreign, { principal: { kind: 'delegate' } });
    assert.equal(foreign.status, 200);
    assert.equal(JSON.parse(foreign.body).result, null);
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
