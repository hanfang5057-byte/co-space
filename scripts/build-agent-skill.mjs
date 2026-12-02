import { readFile, writeFile } from 'node:fs/promises';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.js';

const file = new URL('../apps/local-server/skills/cospace-review/SKILL.md', import.meta.url);
const content = cospaceReviewSkill();
if (process.argv.includes('--check')) {
  const actual = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
  if (actual !== content) throw new Error('Generated Local Server Agent Skill is stale; run node scripts/build-agent-skill.mjs');
} else {
  await writeFile(file, content);
}
