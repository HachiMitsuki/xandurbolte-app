import { readdir, readFile, writeFile } from 'node:fs/promises';

const directory = new URL('../migrations/', import.meta.url);
const names = (await readdir(directory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
  .map((entry) => entry.name)
  .sort();
const migrations = await Promise.all(names.map(async (name) => ({
  name,
  sql: (await readFile(new URL(encodeURIComponent(name), directory), 'utf8')).replace(/\r\n?/g, '\n'),
})));

await writeFile(new URL('../src/server/migrations-bundle.ts', import.meta.url),
  '// 自動で作る。手で直さない。npm run migrations:bundle\n'
  + 'export const bundledMigrations: readonly { name: string; sql: string }[] = '
  + JSON.stringify(migrations, null, 2) + ';\n', 'utf8');
