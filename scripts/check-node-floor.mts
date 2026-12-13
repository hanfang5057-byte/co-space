/**
 * Keep the declared Node floors honest.
 *
 * The workspace tools run on a lower Node than the DSH plugin, and the plugin's
 * bundle targets the host's floor. Nothing used to check that these three stay
 * consistent, so a stale build target or an inflated `engines` claim could ship
 * unnoticed.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (relativePath: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path.join(root, relativePath), 'utf8')) as Record<string, unknown>;

type Version = [number, number, number];

function floor(range: unknown, source: string): Version {
  const value = typeof range === 'string' ? range : '';
  const match = value.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`${source} does not declare a comparable Node floor: ${value}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

const compare = (left: Version, right: Version): number =>
  left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

const workspace = await readJson('package.json');
const dsh = await readJson('adapters/dsh/package.json');
const workspaceEngines = workspace.engines as Record<string, unknown> | undefined;
const dshEngines = dsh.engines as Record<string, unknown> | undefined;
const workspaceFloor = floor(workspaceEngines?.node, 'package.json engines.node');
const dshFloor = floor(dshEngines?.node, 'adapters/dsh/package.json engines.node');

if (compare(workspaceFloor, dshFloor) > 0)
  throw new Error(
    `The workspace (${workspaceFloor.join('.')}) demands a newer Node than the DSH plugin it builds (${dshFloor.join('.')}).`,
  );

const buildSource = await readFile(path.join(root, 'scripts/build-dsh.mts'), 'utf8');
const target = buildSource.match(/target:\s*'node(\d+)'/);
if (!target?.[1])
  throw new Error('scripts/build-dsh.mts does not declare an explicit Node build target.');
if (Number(target[1]) !== dshFloor[0])
  throw new Error(
    `scripts/build-dsh.mts targets node${target[1]} but the plugin declares Node ${dshFloor[0]}.`,
  );

const nvmrc = (await readFile(path.join(root, '.nvmrc'), 'utf8')).trim();
const pinned = Number(nvmrc.split('.')[0]);
if (!Number.isSafeInteger(pinned) || pinned < dshFloor[0])
  throw new Error(`.nvmrc pins Node ${nvmrc}, below the plugin floor ${dshFloor[0]}.`);

console.log(
  `node-floor: workspace >=${workspaceFloor.join('.')}, plugin >=${dshFloor.join('.')}, build target node${target[1]}`,
);
