import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { observe, server } from './adapter.mts';
import { connect } from './store.mts';

const config = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  policy: z.string().min(1),
  prs: z.array(
    z.object({
      number: z.int().positive(),
      risk: z.string().default('unknown'),
      dependencies: z.array(z.int().positive()),
    }),
  ),
  users: z.array(
    z.object({
      actor: z.string().min(1),
      role: z.enum(['maintainer', 'ci', 'audit', 'candidate', 'repair']),
      token: z.string().min(32),
    }),
  ),
});
async function start() {
  const file = z.string().parse(process.argv[2]);
  const settings = config.parse(JSON.parse(await readFile(file, 'utf8')));
  if (new Set(settings.users.map((u) => u.token)).size !== settings.users.length)
    throw Error('duplicate');
  const secret = z.string().min(32).parse(process.env.SHADOW_SECRET);
  const store = await connect(
    z.string().parse(process.env.SHADOW_DATABASE_URL),
    settings.repo + '/dev',
  );
  const http = server({
    store,
    secret,
    repo: settings.repo,
    identity: (auth) => settings.users.find((u) => auth === 'Bearer ' + u.token),
    numbers: async () => settings.prs.map((p) => p.number),
    current: async (n) => {
      const rule = settings.prs.find((p) => p.number === n)!;
      return observe(settings.repo, n, { ...rule, policy: settings.policy }, (url, init) =>
        fetch(url, {
          ...init,
          signal: AbortSignal.timeout(10000),
          headers: process.env.SHADOW_READ_TOKEN
            ? { Authorization: 'Bearer ' + process.env.SHADOW_READ_TOKEN }
            : {},
        }),
      );
    },
  });
  http.listen(8255, '127.0.0.1');
  process.once('SIGTERM', () => http.close(() => void store.close()));
}
start().catch(() => {
  process.stderr.write('shadow_start_failed\n');
  process.exit(1);
});
