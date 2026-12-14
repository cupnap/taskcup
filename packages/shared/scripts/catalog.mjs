// Generate only imports and re-exports. TypeScript infers the catalog from the module declarations.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  watch,
  writeFileSync,
} from 'node:fs';
import ts from 'typescript';
import { require as loadModule } from 'tsx/cjs/api';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const modules = join(src, 'modules');
const output = join(src, 'generated');
mkdirSync(output, { recursive: true });
function write(name, lines) {
  const file = join(output, name);
  const content = lines.join('\n') + '\n';
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content)
    writeFileSync(file, content);
}
// The original public names predate the module directories. Reserve their
// namespaces, including the narrower member namespaces inside project.*.
const namespaces = new Map([
  ['project.members', 'members'],
  ['project.member', 'members'],
  ['project', 'projects'],
  ['account', 'identity'],
  ['admin', 'identity'],
  ['session', 'identity'],
]);
function validate(names) {
  const files = names
    .flatMap((owner) =>
      ['catalog', 'schemas'].map((kind) => ({
        owner,
        kind,
        file: join(modules, owner, kind + '.ts'),
      })),
    )
    .filter(({ file }) => existsSync(file));
  const program = ts.createProgram(
    files.filter((f) => f.kind === 'schemas').map((f) => f.file),
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  );
  const checker = program.getTypeChecker();
  const owners = new Map();
  const declarations = { grants: [], events: [], publicEvents: [], projectFanoutEvents: [] };
  function claim(name, owner) {
    const previous = owners.get(name);
    if (previous && previous !== owner)
      throw Error(`Duplicate name ${name} in modules ${previous} and ${owner}`);
    owners.set(name, owner);
  }
  for (const { owner, kind, file } of files) {
    if (kind === 'schemas') {
      const source = program.getSourceFile(file);
      const module = checker.getSymbolAtLocation(source);
      if (!module) throw Error('Expected a module in ' + file);
      for (const symbol of checker.getExportsOfModule(module))
        claim(symbol.name, owner);
      continue;
    }
    const catalog = loadModule(file, import.meta.url);
    for (const name of catalog.publicEvents ?? []) {
      if (!Object.hasOwn(catalog.events, name))
        throw Error(`Undeclared public event ${name} in module ${owner}`);
      declarations.publicEvents.push(name);
    }
    for (const name of catalog.projectFanoutEvents ?? []) {
      if (!catalog.publicEvents?.includes(name) || !catalog.events[name].shape.projectIds)
        throw Error(`Fanout event ${name} must publish projectIds in module ${owner}`);
      declarations.projectFanoutEvents.push(name);
    }
    for (const field of ['grants', 'events']) {
      for (const name of Object.keys(catalog[field])) {
        claim(name, owner);
        declarations[field].push({ name, owner });
      }
    }
  }
  for (const { name, owner } of [
    ...declarations.grants,
    ...declarations.events,
  ]) {
    const reserved = [...namespaces].find(([prefix]) =>
      name.startsWith(prefix + '.'),
    );
    if (reserved ? reserved[1] !== owner : !name.startsWith(owner + '.'))
      throw Error(`Invalid prefix for ${name} in module ${owner}`);
  }
  return declarations;
}
function generate() {
  const names = readdirSync(modules, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const declarations = validate(names);
  const catalog = names.filter((name) =>
    existsSync(join(modules, name, 'catalog.ts')),
  );
  for (const [target, source] of [['grants','grants'], ['eventSchemas','events']]) {
    const owners = new Set(declarations[source].map(({owner}) => owner));
    write(target + '.ts', [
      ...catalog.flatMap((name, i) => owners.has(name)
        ? [`import * as m${i} from ${JSON.stringify('../modules/' + name + '/catalog')};`] : []),
      `export const ${target} = {`,
      ...declarations[source].map(({name, owner}) => {
        const key = JSON.stringify(name);
        return `  [${key}]: m${catalog.indexOf(owner)}.${source}[${key}],`;
      }),
      '};',
    ]);
  }
  write('catalog.ts', [
    "export {grants} from './grants';",
    "export {eventSchemas} from './eventSchemas';",
    `export const publicEventNames = ${JSON.stringify(declarations.publicEvents)} as const;`,
    `export const projectFanoutEventNames = ${JSON.stringify(declarations.projectFanoutEvents)} as const;`,
  ]);
  write(
    'schemas.ts',
    names
      .filter((name) => existsSync(join(modules, name, 'schemas.ts')))
      .map(
        (name) =>
          `export * from ${JSON.stringify('../modules/' + name + '/schemas')};`,
      ),
  );
}
generate();
if (process.argv.includes('--watch'))
  watch(modules, { recursive: true }, () => {
    // Load the whole dependency graph anew, including schemas imported by a catalog.
    execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      stdio: 'inherit',
    });
  });
