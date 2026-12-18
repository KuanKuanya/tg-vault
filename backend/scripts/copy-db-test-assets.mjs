import { copyFile, mkdir, readdir } from 'node:fs/promises';

const source = new URL('../src/db/', import.meta.url);
const output = new URL(`../output/${process.argv[2] || 'db'}/db/`, import.meta.url);
const migrations = new URL('migrations/', source);
const outputMigrations = new URL('migrations/', output);

await mkdir(outputMigrations, { recursive: true });
for (const name of ['baseline.sql', 'schema.sql', 'snapshot.json']) {
    await copyFile(new URL(name, source), new URL(name, output));
}
for (const name of await readdir(migrations)) {
    if (name.endsWith('.sql')) await copyFile(new URL(name, migrations), new URL(name, outputMigrations));
}
