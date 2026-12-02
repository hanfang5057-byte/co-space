import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function pathsFor(file, event) {
  const source = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
  const eventSection = source.match(new RegExp(`^  ${event}:\\n([\\s\\S]*?)(?=^  [a-z_]+:|^[a-z_]+:|$(?![\\s\\S]))`, 'm'))?.[1];
  assert.ok(eventSection, `${file}: missing ${event} trigger`);
  const paths = eventSection.match(/^    paths:\n((?:^      - .*\n)+)/m)?.[1];
  assert.ok(paths, `${file}: missing ${event} path filter`);
  return [...paths.matchAll(/^      - ['"]([^'"]+)['"]/gm)].map(match => match[1]);
}

test('Rust workspace and binding changes trigger push CI', () => {
  const paths = pathsFor('ci.yml', 'push');
  for (const required of ['crates/**', 'bindings/**', 'Cargo.toml', 'Cargo.lock']) {
    assert.ok(paths.includes(required), `CI push filter must include ${required}`);
  }
});

test('Desktop Rust changes trigger preview workflow on pushes and PRs', () => {
  for (const event of ['push', 'pull_request']) {
    const paths = pathsFor('build-desktop.yml', event);
    for (const required of ['crates/**', 'Cargo.toml', 'Cargo.lock']) {
      assert.ok(paths.includes(required), `Desktop ${event} filter must include ${required}`);
    }
  }
});
