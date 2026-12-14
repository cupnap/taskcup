import {existsSync, readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
export const noticesFile = 'THIRD-PARTY-NOTICES.txt';
const firstParty = new Set(['@taskcup/shared', '@taskcup/sdk']);
const permitted = new Set([
  '0BSD', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BlueOak-1.0.0', 'CC0-1.0',
  'ISC', 'MIT', 'MIT-0', 'Python-2.0', 'Unlicense', 'Zlib',
  // These assets and shared libraries retain their own licenses in the distribution.
  'OFL-1.1', 'LGPL-3.0-or-later',
]);
const licenseFile = /^(?:licen[cs]es?|copying|ofl|unlicense)(?:[_.-].*|$)/i;
const noticeFile = /^(?:notices?|copyright|third[-_ ]party[-_ ](?:licen[cs]es?|notices?))(?:[_.-].*|$)/i;
const readmeFile = /^readme(?:\.[a-z]+)?$/i;
const fontMetrics = /\.afm$/i;
const mitText = /Permission is hereby granted, free of charge,[\s\S]+THE SOFTWARE IS PROVIDED ["'“]AS IS/i;
const iscText = /Permission to use, copy, modify, and\/or distribute this software[\s\S]+THE SOFTWARE IS PROVIDED ["'“]AS IS/i;
const byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// A release can choose one branch of OR and must comply with every branch of AND.
function allowed(expression) {
  const tokens = expression.match(/[^\s()]+|[()]/g) ?? [];
  let position = 0;
  function atom() {
    const token = tokens[position++];
    if (token !== '(') {
      if (!token || token === 'AND' || token === 'OR' || !/^[\w.-]+\+?$/.test(token))
        throw Error('Invalid SPDX operand');
      return permitted.has(token);
    }
    const value = disjunction();
    if (tokens[position++] !== ')') throw Error('Unbalanced SPDX expression');
    return value;
  }
  function conjunction() {
    let value = atom();
    while (tokens[position] === 'AND') {
      position++;
      value = atom() && value;
    }
    return value;
  }
  function disjunction() {
    let value = conjunction();
    while (tokens[position] === 'OR') {
      position++;
      value = conjunction() || value;
    }
    return value;
  }
  try { return disjunction() && position === tokens.length; }
  catch { return false; }
}

function packageDirectory(name, parent) {
  for (let directory = parent;; directory = dirname(directory)) {
    const manifest = join(directory, 'node_modules', name, 'package.json');
    if (existsSync(manifest)) return dirname(realpathSync(manifest));
    if (directory === dirname(directory)) return undefined;
  }
}

function packageFiles(directory) {
  const files = [];
  const pending = [directory];
  while (pending.length) {
    for (const entry of readdirSync(pending.pop(), {withFileTypes:true})) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules') pending.push(path);
      if (!entry.isFile() || ![licenseFile, noticeFile, readmeFile, fontMetrics].some(pattern => pattern.test(entry.name))) continue;
      const name = relative(directory, path).replaceAll('\\', '/');
      let source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
      if (fontMetrics.test(name)) source = source.split('\n').filter(line => /^(?:Comment Copyright|Notice)\b/i.test(line)).join('\n');
      if (source.trim()) files.push({name, source});
    }
  }
  return files.sort((a, b) => byName(a.name, b.name));
}

function mitTerms(text) {
  return /^[ \t]*Permission is hereby granted,[\s\S]+/m.exec(text)?.[0].replace(/\s+/g, ' ').trim();
}

function inferLicense(files) {
  const rootLicenses = files.filter(({name}) => !name.includes('/') && licenseFile.test(name));
  if (rootLicenses.length !== 1) return undefined;
  const text = rootLicenses[0].source;
  const permissionStart = text.indexOf('Permission is hereby granted,');
  if (permissionStart < 0) return undefined;
  const heading = text.slice(0, permissionStart).trim().split('\n').filter(Boolean);
  if (!heading.some(line => /^\s*Copyright\b/i.test(line)) ||
      heading.some(line => !/^\s*(?:MIT License|Copyright\b)/i.test(line))) return undefined;
  const reference = readFileSync(join(repository, 'patches/ldapts.LICENSE'), 'utf8');
  return mitTerms(text) === mitTerms(reference) ? 'MIT' : undefined;
}

function readmeLicense({name, source}) {
  if (!readmeFile.test(name)) return undefined;
  const lines = source.split('\n');
  const heading = lines.findIndex(line => /^#{1,6}\s+Licen[cs](?:e|ing)\s*$/i.test(line));
  if (heading < 0) return undefined;
  const level = lines[heading].indexOf(' ');
  const references = lines.filter(line => /^\[licen[cs]e\]:\s+/i.test(line));
  const end = lines.findIndex((line, index) => {
    const marks = /^#+(?=\s)/.exec(line)?.[0];
    return index > heading && marks && marks.length <= level;
  });
  const section = lines.slice(heading + 1, end === -1 ? undefined : end).filter(line => !references.includes(line)).join('\n').trim();
  return {name:name + ' (license section)', source:[section, ...references].join('\n')};
}

function installedNotice(directory, manifest) {
  const key = `${manifest.name} ${manifest.version}`;
  const files = packageFiles(directory);
  const license = manifest.license ?? inferLicense(files);
  if (typeof license !== 'string' || !license.trim()) throw Error(`${key} has no license declaration or identifiable license text`);
  if (!allowed(license)) throw Error(`${key} has incompatible or unreviewed license terms: ${license}`);
  const published = files.filter(({name}) => [licenseFile, noticeFile, fontMetrics].some(pattern => pattern.test(name.split('/').at(-1))));
  const rootLicense = published.some(({name}) => !name.includes('/') && licenseFile.test(name));
  let hasTerms = rootLicense;
  if (!rootLicense) {
    const readme = files.find(({name}) => readmeFile.test(name));
    const section = readme && readmeLicense(readme);
    if (section) {
      published.push(section);
      hasTerms = mitText.test(section.source) || iscText.test(section.source);
    }
    if (!hasTerms && (!readme || !manifest.repository)) throw Error(`${key} has no accompanying license text or source reference`);
  }
  const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
  let output = `${key}\nLicense: ${license}\n`;
  if (repository) output += `Source: ${repository}\n`;
  if (!hasTerms)
    output += 'The package declares the license above. See its source for the full license text.\n';
  for (const {name, source} of published) output += `\n--- ${name} ---\n${source.trimEnd()}\n`;
  return output;
}

export function dependencyNotices(directory, {bundle = [], traverse = true} = {}) {
  const visited = new Set();
  const notices = new Set();
  const root = resolve(directory);
  function visit(path, project = false, recursive = true) {
    if (visited.has(path)) return;
    visited.add(path);
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    if (!project && !firstParty.has(manifest.name)) notices.add(installedNotice(path, manifest));
    if (!recursive) return;
    const dependencies = {...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies};
    for (const name of Object.keys(dependencies).sort(byName)) {
      const target = packageDirectory(name, path);
      if (target) visit(target);
      else if (!Object.hasOwn(manifest.optionalDependencies ?? {}, name) && !manifest.peerDependenciesMeta?.[name]?.optional)
        throw Error(`Missing installed dependency ${name} for ${manifest.name}`);
    }
  }
  if (traverse) visit(root, true);
  for (const name of bundle) {
    const location = packageDirectory(name, root);
    if (!location) throw Error(`Missing bundled dependency ${name}`);
    visit(location, false, false);
  }
  const header = 'Taskcup third-party notices\n\nEach component retains its stated license.\n';
  return header + (notices.size ? '\n' + [...notices].sort(byName).join('\n') : '\nNo third-party packages are bundled.\n');
}

export function writeNotices(directory, output, options) {
  let text = dependencyNotices(directory, options);
  if (options?.plugin) {
    text += '\nLICENSE-MIT.txt applies to the Taskcup SDK and examples. This plugin uses LICENSE.txt.\n';
    writeFileSync(join(output, 'LICENSE-MIT.txt'), readFileSync(join(repository, 'examples/LICENSE')));
  }
  writeFileSync(join(output, noticesFile), text);
  writeFileSync(join(output, 'LICENSE.txt'), readFileSync(join(repository, 'LICENSE')));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, output] = process.argv.slice(2);
  if (!directory || !output) throw Error('Usage: node scripts/third-party-notices.mjs <installed project> <output directory>');
  writeNotices(directory, output);
}
