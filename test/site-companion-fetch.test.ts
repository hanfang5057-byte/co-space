import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  loadLatestPublishedRelease,
  selectLatestPublishedCompanionRelease,
} from '../scripts/fetch-companion-assets.mts';

test('fetch-companion-assets selects the highest published Companion release', () => {
  assert.deepEqual(
    selectLatestPublishedCompanionRelease([
      { tag_name: 'companion-v0.3.7', draft: false, prerelease: false },
      { tag_name: 'companion-v0.3.8', draft: true, prerelease: false },
      { tag_name: 'browser-companion-v0.3.6', draft: false, prerelease: false },
      { tag_name: 'dsh-v0.3.9', draft: false, prerelease: false },
      { tag_name: 'companion-v0.3.5', draft: false, prerelease: true },
      { tag_name: 'companion-v0.3.10', draft: false, prerelease: false },
      { tag_name: 'companion-v0.3.9-rc.1', draft: false, prerelease: false },
    ]),
    { tag: 'companion-v0.3.10', version: '0.3.10' },
  );
});

test('fetch-companion-assets reports when no published Companion release exists', () => {
  assert.equal(selectLatestPublishedCompanionRelease([]), null);
  assert.equal(
    selectLatestPublishedCompanionRelease([
      { tag_name: 'companion-v0.3.8', draft: true, prerelease: false },
      { tag_name: 'dsh-v0.3.7', draft: false, prerelease: false },
    ]),
    null,
  );
  assert.throws(() => selectLatestPublishedCompanionRelease({}), /releases/u);
});

test('fetch-companion-assets resolves the published release instead of a draft marker', async (t) => {
  const repository = 'fixture/co-space';
  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    if (request.url === `/repos/${repository}/releases?per_page=100`) {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify([
          { tag_name: 'companion-v9.9.9', draft: true, prerelease: false },
          { tag_name: 'companion-v1.2.3', draft: false, prerelease: false },
          { tag_name: 'browser-companion-v1.2.2', draft: false, prerelease: false },
        ]),
      );
      return;
    }
    if (request.url === `/repos/${repository}/releases/tags/companion-v1.2.3`) {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          assets: [
            { name: 'manifest.json', browser_download_url: `${origin}/assets/manifest.json` },
          ],
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.GITHUB_API_URL;
  process.env.GITHUB_API_URL = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  t.after(async () => {
    if (previous === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previous;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const release = await loadLatestPublishedRelease(repository);
  assert.equal(release.tag, 'companion-v1.2.3');
  assert.equal(release.version, '1.2.3');
  assert.equal(
    release.assets?.get('manifest.json')?.url,
    `${process.env.GITHUB_API_URL}/assets/manifest.json`,
  );
});
