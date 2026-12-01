import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { TOOL_NAMES } from '../../packages/agent-contract/src/index.js';

test('isolated production DSH package loads its native core and registers the shared API', async () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const temp = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-package-test-'));
  const output = path.join(temp, 'package');
  const packageRoot = path.join(root, 'dist/dsh-plugin');
  const home = path.join(temp, 'data');
  const sourceRequire = createRequire(path.join(root, 'adapters/dsh/package.json'));
  mkdirSync(output, { recursive: true });
  const copied = new Set();
  const copyDependency = name => {
    if (copied.has(name)) return;
    copied.add(name);
    let directory = path.dirname(sourceRequire.resolve(name));
    while (!existsSync(path.join(directory, 'package.json')) || JSON.parse(readFileSync(path.join(directory, 'package.json'))).name !== name) {
      const parent = path.dirname(directory);
      if (parent === directory) throw new Error(`Cannot locate dependency ${name}`);
      directory = parent;
    }
    const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json')));
    const destination = path.join(output, 'node_modules', name);
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(directory, destination, { recursive: true });
    for (const child of Object.keys(manifest.dependencies || {})) copyDependency(child);
  };
  const routes = [], tools = [], disposers = [];
  const ctx = { get: () => undefined, inject: (_deps, fn) => fn(ctx), effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); }, tools: { register: tool => { tools.push(tool); return () => {}; } }, systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 }, webServer: { register: route => { routes.push(route); return () => {}; } } };
  try {
    execFileSync(process.execPath, ['scripts/build-client.mjs'], { cwd: root, stdio: 'pipe' });
    cpSync(path.join(packageRoot, 'index.js'), path.join(output, 'index.js'));
    cpSync(path.join(packageRoot, 'package.json'), path.join(output, 'package.json'));
    cpSync(path.join(packageRoot, 'native'), path.join(output, 'native'), { recursive: true });
    copyDependency('zod'); copyDependency('@deepseek-ai/schemastery');
    const manifest = JSON.parse(readFileSync(path.join(output, 'package.json')));
    assert.equal(manifest.private, undefined);
    assert.ok(manifest.files.includes('native/**/*.node'));
    const code = readFileSync(path.join(output, 'index.js'), 'utf8');
    assert.doesNotMatch(code, /(?:from\s*|import\s*)["']@cospace\//);
    const plugin = await import(pathToFileURL(path.join(output, 'index.js')).href);
    assert.equal(plugin.name, 'dsh-space'); assert.deepEqual(plugin.inject, ['tools']);
    plugin.apply(ctx, { home });
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...TOOL_NAMES].sort());
    const route = routes.find(route => route.path === '/cospace-api');
    assert.equal(route.auth, 'required');
    const invoke = async body => {
      const request = { method: 'POST', url: '/cospace-api', headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
      let status, text; const response = { writeHead(code) { status = code; }, end(value) { text = value; } };
      await route.handler(request, response); return { status, body: JSON.parse(text) };
    };
    const created = await invoke({ method: 'createDocument', args: { title: '原生插件验证', operationId: 'test' } });
    assert.equal(created.status, 200);
    const list = await invoke({ method: 'listDocuments' });
    assert.equal(list.body.result[0].title, '原生插件验证');
    assert.ok(existsSync(path.join(home, 'review.sqlite')));
  } finally {
    for (const dispose of disposers.reverse()) dispose?.();
    rmSync(temp, { recursive: true, force: true });
  }
});
