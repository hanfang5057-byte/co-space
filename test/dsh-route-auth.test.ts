import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from '../adapters/dsh/index.ts';

/**
 * Minimal Host context: admission belongs to `webServer.register`, so the
 * harness only records the registration and never supplies `connection`.
 */
interface Route {
  kind: string;
  path: string;
  auth: string;
  handler: unknown;
}

function createHarness({ get = () => undefined }: { get?: (name: string) => unknown } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-route-auth-'));
  const routes: Route[] = [];
  const disposers: Array<() => void> = [];
  const ctx = {
    get,
    inject: (_deps: ['systemPrompt'] | ['webServer'], callback: (context: unknown) => void) =>
      callback(ctx),
    effect: (callback: () => void | (() => void)) => {
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    webServer: {
      register: (value: Route) => {
        routes.push(value);
        return () => {};
      },
    },
  } as unknown as Parameters<typeof apply>[0];
  apply(ctx, { home });
  return {
    routes,
    route: routes.find((value) => value.path === '/cospace-api'),
    dispose: () => {
      disposers.reverse().forEach((dispose) => dispose?.());
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function request(body: unknown, headers: Record<string, string> = {}) {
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
    writeHead(status: number) {
      this.status = status;
    },
    end(body?: string) {
      this.body = body ?? '';
    },
  };
}

test('the CoSpace HTTP route delegates admission to the Host with auth required', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const { route, dispose } = createHarness();
  try {
    // The handler answers exactly this path; every other path stays with the Host.
    assert.equal(route!.kind, 'exact');
    assert.equal(route!.path, '/cospace-api');
    assert.equal(route!.auth, 'required');
    assert.equal(typeof route!.handler, 'function');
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
    const route = routes.find((value) => value.path === '/cospace-events');
    assert.equal(route!.kind, 'exact');
    assert.equal(route!.auth, 'required');
    assert.equal(typeof route!.handler, 'function');
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('an admitted request reaches the CoSpace API without the connection service', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-allow-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const { route, dispose } = createHarness();
  try {
    const res = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'listDocuments' }),
      res,
      { principal: { kind: 'owner' } },
    ]);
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
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request(
        { method: 'listDocuments' },
        { origin: 'https://space.example', host: '127.0.0.1:3080' },
      ),
      res,
      { principal: { kind: 'owner' } },
    ]);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { result: [] });
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a request without an admitted owner Peer cannot use the review profile', async () => {
  const { route, dispose } = createHarness();
  try {
    const missing = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'listDocuments' }),
      missing,
    ]);
    assert.equal(missing.status, 403);
    assert.equal(JSON.parse(missing.body).error.code, 'FORBIDDEN');

    const malformed = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'listDocuments' }),
      malformed,
      { admitted: true },
    ]);
    assert.equal(malformed.status, 403);
    assert.equal(JSON.parse(malformed.body).error.code, 'FORBIDDEN');
  } finally {
    dispose();
  }
});

test('the admitted Peer decides whose account profile the API may read', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-route-auth-peer-'));
  const previous = process.env.DSH_SPACE_HOME;
  process.env.DSH_SPACE_HOME = home;
  const account = {
    async getState() {
      return { status: 'credential-stored' };
    },
    async getProfile() {
      return {
        status: 'ready',
        value: { name: 'Owner', avatarUrl: 'https://example.com/avatar.png' },
      };
    },
  };
  const { route, dispose } = createHarness({
    get: (name) => (name === 'deepseekAccount' ? account : undefined),
  });
  try {
    // The Host fixes a Peer's identity; the plugin may show the local owner's
    // profile only to that owner.
    const owner = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'getUser', args: { locale: 'en' } }),
      owner,
      {
        principal: { kind: 'owner' },
      },
    ]);
    assert.equal(owner.status, 200);
    assert.deepEqual(JSON.parse(owner.body).result, {
      signedIn: true,
      name: 'Owner',
      avatarUrl: 'https://example.com/avatar.png',
    });

    const foreign = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'getUser', args: { locale: 'en' } }),
      foreign,
      {
        principal: { kind: 'delegate' },
      },
    ]);
    assert.equal(foreign.status, 200);
    assert.equal(JSON.parse(foreign.body).result, null);
  } finally {
    dispose();
    if (previous === undefined) delete process.env.DSH_SPACE_HOME;
    else process.env.DSH_SPACE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('an admitted non-owner peer cannot use the owner review profile', async () => {
  const { route, routes, dispose } = createHarness();
  try {
    const denied = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'listDocuments' }),
      denied,
      { principal: { kind: 'delegate' } },
    ]);
    assert.equal(denied.status, 403);
    assert.equal(JSON.parse(denied.body).error.code, 'FORBIDDEN');

    const owner = response();
    await Reflect.apply(route!.handler as (...args: never[]) => Promise<void>, undefined, [
      request({ method: 'listDocuments' }),
      owner,
      { principal: { kind: 'owner' } },
    ]);
    assert.equal(owner.status, 200);
    assert.deepEqual(JSON.parse(owner.body).result, []);

    const events = routes.find((value) => value.path === '/cospace-events');
    assert.ok(events);
    const stream = response();
    await Reflect.apply(events.handler as (...args: never[]) => Promise<void>, undefined, [
      { method: 'GET', url: '/cospace-events', headers: {} },
      stream,
      { principal: { kind: 'delegate' } },
    ]);
    assert.equal(stream.status, 403);
  } finally {
    dispose();
  }
});
