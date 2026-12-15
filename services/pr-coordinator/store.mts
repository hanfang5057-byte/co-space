import postgres from 'postgres';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { empty, type State } from './kernel.mts';
export async function connect(url: string, branch: string) {
  const sql = postgres(url, { onnotice: () => {} });
  await sql.unsafe(await readFile(new URL('./migration.sql', import.meta.url), 'utf8'));
  await sql`insert into shadow_branch values(${branch},${JSON.stringify(empty())}::text::jsonb) on conflict do nothing`;
  async function transact(
    key: string,
    input: unknown,
    change: (state: State, now: number) => unknown,
  ) {
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return sql.begin(async (tx) => {
      const [row] = await tx<
        { state: State }[]
      >`select state from shadow_branch where name=${branch} for update`;
      if (!row) throw Error('missing');
      const [prior] =
        await tx`select request,response from shadow_event where branch=${branch} and key=${key}`;
      if (prior) {
        if (prior.request !== digest) throw Error('duplicate');
        return prior.response;
      }
      const [{ now }] =
        (await tx`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`) as [
          { now: number },
        ];
      const response = change(row.state, now) ?? null;
      await tx`update shadow_branch set state=${JSON.stringify(row.state)}::text::jsonb where name=${branch}`;
      await tx`insert into shadow_event(branch,key,request,response) values(${branch},${key},${digest},${JSON.stringify(response)}::text::jsonb)`;
      for (const [candidate, action] of Object.entries(row.state.outbox))
        await tx`insert into shadow_outbox values(${branch},${candidate},${action}) on conflict do nothing`;
      await tx`delete from shadow_outbox where branch=${branch} and not(candidate=any(${Object.keys(row.state.outbox)}::text[]))`;
      if (key.startsWith('github:'))
        await tx`update shadow_inbox set processed=now() where branch=${branch} and delivery=${key.slice(7)}::uuid`;
      return response;
    });
  }
  return {
    transact,
    async receive(delivery: string) {
      await sql`insert into shadow_inbox(branch,delivery) values(${branch},${delivery}) on conflict do nothing`;
    },
    async pending() {
      return sql<
        { delivery: string }[]
      >`select delivery from shadow_inbox where branch=${branch} and processed is null order by received limit 100`;
    },
    async read() {
      const [row] = await sql<
        { state: State }[]
      >`select state from shadow_branch where name=${branch}`;
      return row!.state;
    },
    close: () => sql.end(),
  };
}
