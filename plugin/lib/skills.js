// Load the vendored modulator skills for DSH runtime registration.
// Files under skills/ are vendored and never edited; wording that names Pi's
// `/skill:name` invocation or Pi `oldText` anchors is reworded in memory for
// the DSH skill catalog and model-facing content.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rewriteModelFacingText } from './normalize.js';

export const BUNDLED_SKILLS = Object.freeze(['modulator-spec', 'modulator-build', 'modulator-review']);

function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[kv[1]] = value;
  }
  return { meta, body: match[2] };
}

function rewriteSkillText(text) {
  const dshText = String(text ?? '').replace(/\/skill:(modulator-[a-z0-9-]+)/g, '/$1');
  return rewriteModelFacingText(dshText);
}

/**
 * Read and adapt the three bundled skills into DSH SkillRegistration objects.
 * @returns {Array<{ name: string, description: string, content: string, path: string, source: string, invocation: { modelInvocable: boolean, userInvocable: boolean } }>} Skills ready for ctx.skills.register.
 */
export function loadBundledSkills() {
  const skills = [];
  for (const name of BUNDLED_SKILLS) {
    const fileUrl = new URL(`../../skills/${name}/SKILL.md`, import.meta.url);
    const raw = readFileSync(fileUrl, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const description = rewriteSkillText(meta.description ?? `Modulator ${name} skill.`);
    skills.push({
      name,
      description,
      content: rewriteSkillText(body),
      path: fileURLToPath(fileUrl),
      source: 'bundled',
      invocation: {
        modelInvocable: String(meta['disable-model-invocation']).toLowerCase() !== 'true',
        userInvocable: true,
      },
    });
  }
  return skills;
}
