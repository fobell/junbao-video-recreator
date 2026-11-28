import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from './skills/junbao-video-recreator/scripts/core.mjs';
import { zip } from './skills/junbao-video-recreator/scripts/archive.mjs';

const project = path.dirname(fileURLToPath(import.meta.url));
const name = 'junbao-video-recreator';
const skill = path.join(project, 'skills', name);
const entries = [];

async function add(relative) {
  const folder = path.join(skill, relative);
  for (const file of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (file.name.startsWith('.')) continue;
    const child = path.posix.join(relative, file.name);
    if (file.isDirectory()) await add(child);
    else if (file.isFile()) entries.push([name + '/' + child, await readFile(path.join(skill, child))]);
  }
}

for (const folder of ['scripts', 'references']) await add(folder);
entries.push([name + '/SKILL.md', await readFile(path.join(skill, 'SKILL.md'))]);
entries.push([name + '/LICENSE', await readFile(path.join(project, 'LICENSE'))]);
const output = path.resolve(process.argv[2] ?? path.join(project, 'dist', name + '.zip'));
await atomicWrite(output, zip(entries));
console.log(output);
