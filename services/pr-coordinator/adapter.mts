import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { z } from 'zod';
import { reconcile, work, decide, status, claim, snapshot } from './kernel.mts';
import type { connect } from './store.mts';
type Store = Awaited<ReturnType<typeof connect>>;
export async function observe(
  repo: string,
  n: number,
  policy: { risk: string; policy: string; dependencies: number[] },
  read: typeof fetch,
) {
  const root = 'https://api.github.com/repos/' + repo;
  async function get(path: string) {
    const res = await read(root + path, { method: 'GET', redirect: 'error' });
    if (!res.ok) throw Error('github');
    return res.json();
  }
  const pr = z
    .object({
      number: z.literal(n),
      head: z.object({ sha: z.string() }),
      base: z.object({ ref: z.literal('dev') }),
      merged: z.boolean(),
      state: z.enum(['open', 'closed']),
      draft: z.boolean(),
    })
    .parse(await get('/pulls/' + n));
  const base = z.object({ sha: z.string() }).parse(await get('/commits/dev'));
  return snapshot.parse({
    ...policy,
    number: n,
    head: pr.head.sha,
    base: base.sha,
    open: pr.state === 'open',
    draft: pr.draft,
    landed: pr.merged,
  });
}
interface Options {
  store: Store;
  secret: string;
  identity: (
    authorization: string,
  ) => { actor: string; role: 'maintainer' | 'ci' | 'audit' | 'candidate' | 'repair' } | undefined;
  current: (n: number) => ReturnType<typeof observe>;
  numbers: () => Promise<number[]>;
  repo: string;
}
export function server(o: Options) {
  if (!o.secret) throw Error('secret');
  let tail = Promise.resolve();
  function sync(key: string) {
    const next = tail.then(async () => {
      await o.store.receive(key);
      const batch = await o.store.pending();
      if (!batch.length) return;
      const rows = await Promise.all((await o.numbers()).map(o.current));
      if (new Set(rows.map((r) => r.base)).size > 1) throw Error('base moved');
      for (const item of batch)
        await o.store.transact('github:' + item.delivery, item.delivery, (s, now) => {
          for (const row of rows) reconcile(s, row, now);
        });
    });
    tail = next.catch(() => {});
    return next;
  }
  const http = createServer(async (req, res) => {
    function send(code: number, value: unknown) {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    }
    try {
      const path = req.url ?? '';
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1048576) throw Error('size');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (req.method === 'POST' && path === '/events') {
        const signature = Buffer.from(
          'sha256=' + createHmac('sha256', o.secret).update(body).digest('hex'),
        );
        const supplied = Buffer.from(String(req.headers['x-hub-signature-256']));
        if (signature.length !== supplied.length || !timingSafeEqual(signature, supplied))
          return send(403, null);
        const event = z
          .object({
            repository: z.object({ full_name: z.literal(o.repo) }),
            action: z.string().optional(),
            ref: z.string().optional(),
          })
          .parse(JSON.parse(body.toString()));
        const kind = req.headers['x-github-event'];
        if (
          kind === 'pull_request' ||
          (kind === 'push' && event.ref === 'refs/heads/dev') ||
          ((kind === 'check_run' || kind === 'workflow_run') && event.action === 'completed')
        )
          await sync(z.uuid().parse(req.headers['x-github-delivery']));
        return send(202, null);
      }
      const user = o.identity(req.headers.authorization ?? '');
      if (!user) return send(403, null);
      const pr = path.match(/^\/prs\/(\d+)$/);
      if (req.method === 'GET' && pr) {
        const p = (await o.store.read()).prs[Number(pr[1])];
        return p ? send(200, status(p, Date.now())) : send(404, null);
      }
      if (req.method !== 'POST') return send(404, null);
      const key = z.uuid().parse(req.headers['idempotency-key']);
      const input: unknown = JSON.parse(body.toString());
      const task = path.match(/^\/tasks\/([a-f0-9]{40})\/(heartbeat|result)$/);
      const candidate = path.match(/^\/candidates\/([a-f0-9]{40})\/decision$/);
      const result = await o.store.transact(
        user.actor + ':' + key,
        [path, input, user.role],
        (s, now) => {
          if (candidate && user.role === 'maintainer')
            return decide(s, candidate[1]!, user.actor, input, now);
          if (path === '/tasks/claim' && claim.parse(input).kind === user.role)
            return work(s, user.actor, now, input);
          if (
            task &&
            Object.values(s.prs).some((p) =>
              p.tasks.some((t) => t.id === task[1] && t.kind === user.role),
            )
          )
            return work(s, user.actor, now, input, task[1], task[2] === 'heartbeat');
          throw Error('forbidden');
        },
      );
      send(200, result);
    } catch {
      send(409, { error: 'rejected' });
    }
  });
  const timer = setInterval(() => void sync(randomUUID()).catch(() => {}), 60000);
  timer.unref();
  http.once('close', () => clearInterval(timer));
  return http;
}
