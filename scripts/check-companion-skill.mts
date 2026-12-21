/**
 * Guard the Rust Companion's generated inputs.
 *
 * The Rust binary embeds two generated artefacts: the CoSpace review skill and
 * its release version. Both are produced elsewhere (the shared Agent contract
 * and `release/cospace-companion-version.json`), so they must be copied rather than
 * maintained by hand:
 *
 *   node scripts/check-companion-skill.mts           # verify
 *   node scripts/check-companion-skill.mts --write   # refresh the embedded copy
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillPath = path.join(root, 'apps/cospace-companion/skill/cospace-review/SKILL.md');
const cargoPath = path.join(root, 'apps/cospace-companion/Cargo.toml');
const markerPath = path.join(root, 'release/cospace-companion-version.json');

const problems: string[] = [];

const generated = cospaceReviewSkill();
const embedded = await readFile(skillPath, 'utf8').catch(() => null);
if (embedded === null) {
  problems.push(`apps/cospace-companion/skill/cospace-review/SKILL.md is missing`);
} else if (embedded !== generated) {
  if (process.argv.includes('--write')) {
    await writeFile(skillPath, generated);
    console.log('check-companion-skill: refreshed the embedded skill from the Agent contract');
  } else {
    problems.push(
      'apps/cospace-companion/skill/cospace-review/SKILL.md differs from the generated Agent skill; run `npm run sync:companion-skill`',
    );
  }
}

const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { version?: unknown };
const cargo = await readFile(cargoPath, 'utf8');
const declared = /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1];
if (typeof marker.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(marker.version)) {
  problems.push('release/cospace-companion-version.json does not declare a stable version');
} else if (declared !== marker.version) {
  problems.push(
    `apps/cospace-companion/Cargo.toml declares ${JSON.stringify(declared)} but the release marker is ${marker.version}; run \`npm run sync:browser-companion-version\``,
  );
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`check-companion-skill: ${problem}`);
  process.exit(1);
}
console.log(
  `check-companion-skill: embedded skill and Companion version ${marker.version} are current`,
);
