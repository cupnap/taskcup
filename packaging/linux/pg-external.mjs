import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

const variables = {
  sslmode: 'PGSSLMODE',
  sslrootcert: 'PGSSLROOTCERT',
  sslcert: 'PGSSLCERT',
  sslkey: 'PGSSLKEY',
  connect_timeout: 'PGCONNECT_TIMEOUT',
  target_session_attrs: 'PGTARGETSESSIONATTRS',
  options: 'PGOPTIONS',
  application_name: 'PGAPPNAME',
};
const supported = new Set(['password', ...Object.keys(variables)]);

function connection(value) {
  if (!value || /[\s\u0000-\u001f]/u.test(value)) throw new Error('Invalid PostgreSQL connection URL');
  const url = new URL(value);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || !url.hostname || !url.username ||
      !url.pathname.slice(1) || url.hash || url.hostname.includes('%')) throw new Error('Invalid PostgreSQL connection URL');
  const seen = new Set();
  for (const name of url.searchParams.keys()) {
    if (!supported.has(name) || seen.has(name)) throw new Error('Unsupported or duplicate connection option');
    seen.add(name);
  }
  const database = decodeURI(url.pathname.slice(1));
  if (['postgres', 'template0', 'template1'].includes(database) || /[\u0000-\u001f]/u.test(database) ||
      Buffer.byteLength(database) > 63) throw new Error('A dedicated PostgreSQL database is required');
  return url;
}

try {
  const [command, ...args] = process.argv.slice(2);
  const url = connection(process.env.DATABASE_URL);
  if (command === 'database-identity') {
    const target = [url.hostname.toLowerCase(), url.port || '5432', decodeURI(url.pathname.slice(1))].join('\0');
    process.stdout.write(createHash('sha256').update(target).digest('hex') + '\n');
  } else if (command === 'database-name') {
    process.stdout.write(decodeURI(url.pathname.slice(1)) + '\n');
  } else if (command !== 'check') {
    if (!['psql', 'pg_dump', 'pg_restore'].includes(command)) throw new Error('Unknown PostgreSQL command');
    const bin = process.env.TASKCUP_PG_BIN;
    if (!bin) throw new Error('PostgreSQL client runtime is required');
    const env = {
      PATH: '/usr/bin:/bin',
      LANG: process.env.LANG ?? 'C.UTF-8',
      PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
      PGPORT: url.port || '5432',
      PGDATABASE: decodeURI(url.pathname.slice(1)),
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: url.searchParams.get('password') || decodeURIComponent(url.password),
      PGCONNECT_TIMEOUT: '10',
    };
    for (const [option, variable] of Object.entries(variables)) {
      if (url.searchParams.has(option)) env[variable] = url.searchParams.get(option);
    }
    const result = spawnSync(`${bin}/${command}`, args, {env, stdio: 'inherit'});
    process.exitCode = result.status ?? 1;
  }
} catch {
  console.error('Cannot use the configured PostgreSQL connection.');
  process.exitCode = 1;
}
