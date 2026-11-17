// @ts-check
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @typedef {{JSON_SCHEMA:unknown,load:(text:string,options:{schema:unknown})=>unknown}} YamlReader */
// The installed YAML package has no declarations; parsed values stay unknown until checked.
const require = createRequire(import.meta.url);
const yamlReader = /** @type {YamlReader} */ (require('js-yaml'));

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, '..', '..');

/** @typedef {{name:string,description:string}} SkillEntry */
/** @typedef {{code:string,message:string,kind?:'skills'|'commands',name?:string}} ListingError */

/** @param {{type?:string,json?:boolean}} options */
export default async function list(options) {
  const { type = 'all' } = options;

  if (!['skills', 'commands', 'all'].includes(type)) {
    const message = `无效的列表类型 ${JSON.stringify(type)}。可选值：skills | commands | all`;
    if (options.json) printJsonList(type, [], [], [{ code: 'INVALID_TYPE', message }]);
    else {
      console.error(message);
      process.exitCode = 1;
    }
    return;
  }

  const skills = type === 'commands' ? { items: [], available: true, errors: [] } : readSkills();
  const commands = type === 'skills' ? { files: [], errors: [] } : readCommandFiles();
  if (options.json) {
    printJsonList(type, skills.items, commands.files, [...skills.errors, ...commands.errors]);
  } else {
    printTextList(type, skills, commands);
  }
}

function readSkills() {
  /** @type {SkillEntry[]} */
  const items = [];
  /** @type {ListingError[]} */
  const errors = [];
  let entries;
  const skillsDir = join(ASSETS_DIR, 'skills');
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    errors.push({ code: 'DIRECTORY_READ_FAILED', kind: 'skills', message: '无法读取技能目录。' });
    return { items, available: false, errors };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = join(skillsDir, entry.name, 'SKILL.md');
    try {
      if (statSync(skillMd).isFile()) {
        items.push({
          name: entry.name,
          description: extractDescription(readFileSync(skillMd, 'utf-8')),
        });
      }
    } catch (error) {
      const missing =
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR');
      if (!missing)
        errors.push({
          code: 'SKILL_READ_FAILED',
          kind: 'skills',
          name: entry.name,
          message: '无法读取技能文件。',
        });
    }
  }
  return { items, available: true, errors };
}

function readCommandFiles() {
  /** @type {ListingError[]} */
  const errors = [];
  try {
    const entries = readdirSync(join(ASSETS_DIR, 'commands'), { withFileTypes: true });
    return {
      files: entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name),
      errors,
    };
  } catch {
    errors.push({ code: 'DIRECTORY_READ_FAILED', kind: 'commands', message: '无法读取命令目录。' });
    return { files: [], errors };
  }
}

/**
 * @param {string} type
 * @param {ReturnType<typeof readSkills>} skills
 * @param {ReturnType<typeof readCommandFiles>} commands
 */
function printTextList(type, skills, commands) {
  if (type === 'skills' || type === 'all') {
    console.log('\n  Skills:');
    if (!skills.available) console.log('    (no skills found)');
    for (const skill of skills.items) {
      console.log(`    ${skill.name} — ${Array.from(skill.description).slice(0, 80).join('')}`);
    }
  }
  if (type === 'commands' || type === 'all') {
    console.log('\n  Commands:');
    if (commands.files.length === 0) console.log('    (no commands found)');
    for (const file of commands.files) console.log(`    /${file.replace('.md', '')}`);
  }
  console.log('');
}

/** @param {string} left @param {string} right */
function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {string} type @param {SkillEntry[]} skills @param {string[]} files @param {ListingError[]} errors */
function printJsonList(type, skills, files, errors) {
  console.log(
    JSON.stringify(
      {
        schema_version: 1,
        ok: errors.length === 0,
        type,
        skills: [...skills].sort((left, right) => compareText(left.name, right.name)),
        commands: files
          .map((file) => ({ name: file.slice(0, -3) }))
          .sort((left, right) => compareText(left.name, right.name)),
        errors: [...errors].sort(
          (left, right) =>
            compareText(left.kind ?? '', right.kind ?? '') ||
            compareText(left.name ?? '', right.name ?? '') ||
            compareText(left.code, right.code)
        ),
      },
      null,
      2
    )
  );
  if (errors.length > 0) process.exitCode = 1;
}

/** @param {string} yaml @returns {string|null} */
function frontmatterDescription(yaml) {
  try {
    const metadata = yamlReader.load(yaml, { schema: yamlReader.JSON_SCHEMA });
    if (
      metadata &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      Object.hasOwn(metadata, 'description') &&
      'description' in metadata &&
      typeof metadata.description === 'string'
    )
      return metadata.description;
  } catch {
    // Malformed optional metadata must not hide an otherwise listable skill.
  }
  return null;
}

/** @param {string} text */
function descriptionLine(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/** @param {string} content */
function extractDescription(content) {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  const description = header ? descriptionLine(frontmatterDescription(header[1]) ?? '') : '';
  if (description) return description;
  const body = header ? text.slice(header[0].length) : text;
  const title = /^#[ \t]+(.+)$/m.exec(body)?.[1] ?? '';
  return descriptionLine(title) || '(no description)';
}
