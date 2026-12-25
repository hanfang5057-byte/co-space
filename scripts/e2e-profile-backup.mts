// Run after build:browser-extension with COSPACE_E2E_CHROME set to Chromium.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, evaluatePage, listTargets, openTarget, record } from './lib/cdp-page.mts';

let stage = 'setup';
function check(value: unknown): asserts value {
  if (!value) throw new Error('Backup assertion failed');
}
async function wait(probe: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await probe()) return;
    await delay(80);
  }
  throw new Error('Backup condition timed out');
}
const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
function lifecycle(run: string, action: string, extension: string) {
  const child = spawnSync(process.execPath, ['scripts/acceptance.mts', action, '0', sha, run], {
    env: { ...process.env, COSPACE_E2E_EXTENSION: extension },
    encoding: 'utf8',
    timeout: 60000,
  });
  const result = record(JSON.parse(child.stdout));
  check(child.status === 0 && result?.status === 'passed');
  return result;
}
// Restore is the existing empty-profile operation. Avoid opening the target on
// the default review URL, which now initializes the ordinary first-run sample
// before this migration test can consume the backup. Restoring into a profile
// that already contains that sample remains tracked by issue #357.
async function open(run: string, extension: string, skipFirstRun = false) {
  const { port } = lifecycle(run, 'start', extension);
  check(typeof port === 'number');
  let id = '';
  await wait(async () => {
    const worker = (await listTargets(port)).find(
      (t) =>
        t.type === 'service_worker' &&
        t.url.endsWith('/background.bundle.js') &&
        /^chrome-extension:\/\/[a-p]{32}\//.test(t.url),
    );
    if (!worker) return false;
    id = new URL(worker.url).hostname;
    return true;
  });
  const address =
    'chrome-extension://' +
    id +
    '/review.html' +
    (skipFirstRun ? '?id=migration-restore-before-first-run' : '');
  const tab = await openTarget(port, address);
  const evaluate = (expression: string) =>
    evaluatePage({ debuggerUrl: tab.webSocketDebuggerUrl }, expression, 15000);
  await wait(
    async () =>
      (await evaluate(
        'String(!!document.querySelector(\'button[title="Profile backup"],button[title="数据备份"]\'))',
      ).catch(() => '')) === 'true',
  );
  await evaluate(
    'String(document.querySelector(\'button[title="Profile backup"],button[title="数据备份"]\').click())',
  );
  await wait(
    async () =>
      (await evaluate("String(!!document.querySelector('.space-profile-backup-file input'))")) ===
      'true',
  );
  // Compare all stores, including operation history. Ignore only the export envelope and time.
  const snapshot = () =>
    evaluate(`(async()=>{const reply=await chrome.runtime.sendMessage({type:'backup-export'});
 if(!reply.ok)throw Error(); const stores=JSON.parse(reply.result).stores;
 return JSON.stringify(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(stores))))));})()`);
  return { evaluate, snapshot, url: tab.webSocketDebuggerUrl };
}
type Page = Awaited<ReturnType<typeof open>>;
async function download(page: Page, dir: string, multi: boolean) {
  stage = 'seed';
  const seed = await page.evaluate(`(async()=>{
 const call=async(method,args)=>{const r=await chrome.runtime.sendMessage({type:'review-api',method,args});if(!r.ok)throw Error();return r.result};
 const folder=await call('createFolder',{name:'验收📁',baseTreeRevision:(await call('getTreeSnapshot',{})).treeRevision,operationId:crypto.randomUUID()});
 const doc=await call('createDocument',{parentId:folder.id,content:'hello 世界📄'+ '文😀'.repeat(${multi ? 620000 : 2}),operationId:crypto.randomUUID()});
 await call('createComment',{docId:doc.id,quote:'hello',body:'批注✅',anchor:{from:0,to:5,version:doc.version},operationId:crypto.randomUUID()});
 return 'ready';})()`);
  check(seed === 'ready');
  stage = 'download';
  const connection = await connect(page.url);
  try {
    await connection.command('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: dir,
    });
    await page.evaluate(
      "String(document.querySelector('.space-profile-backup-actions button').click())",
    );
    // Chromium may finish the small manifest before a large part.
    await wait(async () => {
      const names = readdirSync(dir);
      const manifest = names.find((name) => name.endsWith('.manifest.json'));
      if (!manifest) return false;
      const parsed = record(JSON.parse(readFileSync(path.join(dir, manifest), 'utf8')));
      const count = parsed?.parts;
      check(parsed?.documents === 2);
      return (
        typeof count === 'number' &&
        names.filter((name) => name.endsWith('.json')).length === count + 1
      );
    });
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => path.join(dir, name));
    check(multi ? files.length >= 3 : files.length === 2);
    return files;
  } finally {
    connection.close();
  }
}
async function restore(page: Page, files: string[], expected: RegExp) {
  const connection = await connect(page.url);
  try {
    const root = record((await connection.command('DOM.getDocument')).root);
    const { nodeId } = await connection.command('DOM.querySelector', {
      nodeId: root?.nodeId,
      selector: '.space-profile-backup-file input',
    });
    await connection.command('DOM.setFileInputFiles', { nodeId, files });
    await wait(
      async () =>
        (await page.evaluate(
          "String(!!document.querySelector('.space-profile-backup-dialog button.is-primary:enabled'))",
        )) === 'true',
    );
    await connection.command('Page.enable');
    await Promise.all([
      page.evaluate(
        "String(document.querySelector('.space-profile-backup-dialog button.is-primary').click())",
      ),
      wait(async () =>
        connection.command('Page.handleJavaScriptDialog', { accept: true }).then(
          () => true,
          () => false,
        ),
      ),
    ]);
    await wait(async () =>
      expected.test(
        await page.evaluate(
          "document.querySelector('.space-profile-backup-status[role=status]')?.textContent ?? ''",
        ),
      ),
    );
  } finally {
    connection.close();
  }
}
async function exercise(multi: boolean) {
  const source = randomUUID(),
    target = randomUUID();
  stage = 'prepare';
  const extension = path.resolve('apps/browser-extension/dist/unpacked');
  const directory = lifecycle(source, 'prepare', extension).directory;
  try {
    check(typeof directory === 'string');
    const unpacked = path.join(directory, 'build');
    check(
      spawnSync('unzip', [
        '-q',
        'apps/browser-extension/dist/cospace-browser-extension.zip',
        '-d',
        unpacked,
      ]).status === 0,
    );
    stage = 'source';
    const original = await open(source, unpacked);
    const dir = path.join(directory, 'downloads');
    mkdirSync(dir);
    const files = await download(original, dir, multi);
    const digest = await original.snapshot();
    lifecycle(source, 'stop', unpacked);
    stage = 'destination';
    lifecycle(target, 'prepare', unpacked);
    try {
      let page = await open(target, unpacked, true);
      const empty = await page.snapshot();
      check(empty !== digest);
      const parts = files.filter((name) => !name.endsWith('.manifest.json'));
      const first = parts[0];
      check(first);
      if (multi) {
        const mismatch = /do not match|分片与清单不一致/;
        stage = 'missing';
        await restore(
          page,
          files.filter((name) => name !== first),
          mismatch,
        );
        check((await page.snapshot()) === empty);
        stage = 'tampered';
        const text = readFileSync(first, 'utf8');
        check(text.includes('hello'));
        writeFileSync(first, text.replace('hello', 'HELLO'));
        await restore(page, files, mismatch);
        check((await page.snapshot()) === empty);
        writeFileSync(first, text);
        // Stop after one acknowledged part, before the commit message.
        stage = 'interrupt';
        check(
          (await page.evaluate(`(async()=>{const send=m=>chrome.runtime.sendMessage(m);
 const {result:{token}}=await send({type:'backup-import-begin'});
 return String((await send({type:'backup-import-part',token,index:0,text:${JSON.stringify(text)}})).ok)})()`)) ===
            'true',
        );
        lifecycle(target, 'stop', unpacked);
        page = await open(target, unpacked, true);
        check((await page.snapshot()) === empty);
      }
      stage = 'restore';
      const selection = multi ? files.reverse() : [first];
      await restore(
        page,
        selection,
        /Restored 2 documents and 1 folders|已恢复 2 份文档和 1 个文件夹/,
      );
      check((await page.snapshot()) === digest);
      stage = 'restart';
      lifecycle(target, 'stop', unpacked);
      page = await open(target, unpacked);
      check((await page.snapshot()) === digest);
      stage = 'repeat';
      await restore(page, selection, /already contains data|当前资料库已有数据/);
      check((await page.snapshot()) === digest);
    } finally {
      lifecycle(target, 'cleanup', unpacked);
    }
  } finally {
    lifecycle(source, 'cleanup', extension);
  }
}
try {
  for (const multi of [false, true]) {
    await exercise(multi);
    console.log(multi ? 'multipart passed' : 'single passed');
  }
} catch {
  console.error('Profile backup failed at ' + stage);
  process.exitCode = 1;
}
