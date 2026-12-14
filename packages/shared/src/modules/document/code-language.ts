import { codeLanguages, type CodeLanguage } from './model';

const aliases = new Map<string, CodeLanguage>(Object.entries({
  text: 'plaintext', txt: 'plaintext', plain: 'plaintext',
  sh: 'bash', zsh: 'bash', ksh: 'bash', console: 'shell', shellsession: 'shell', powershell: 'shell', ps1: 'shell',
  h: 'c', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', 'c#': 'csharp', cs: 'csharp',
  patch: 'diff', golang: 'go', gql: 'graphql', toml: 'ini', conf: 'ini', cfg: 'ini', properties: 'ini',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript', ecmascript: 'javascript',
  json5: 'json', jsonc: 'json', kt: 'kotlin', kts: 'kotlin', make: 'makefile', mk: 'makefile', md: 'markdown',
  objc: 'objectivec', 'obj-c': 'objectivec', 'objective-c': 'objectivec', pl: 'perl', py: 'python', py3: 'python',
  python3: 'python', rb: 'ruby', rs: 'rust', sass: 'scss', postgresql: 'sql', postgres: 'sql', pgsql: 'sql', mysql: 'sql',
  plsql: 'sql', tsql: 'sql', ts: 'typescript', tsx: 'typescript', vb: 'vbnet', 'vb.net': 'vbnet', visualbasic: 'vbnet',
  html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml', rss: 'xml', atom: 'xml', xsl: 'xml', plist: 'xml', yml: 'yaml',
} satisfies Record<string, CodeLanguage>));
const known = new Set<string>(codeLanguages);

export function codeLanguage(name: string | null | undefined): CodeLanguage | undefined {
  const key = name?.trim().toLowerCase();
  if (!key) return undefined;
  return known.has(key) ? key as CodeLanguage : aliases.get(key);
}
