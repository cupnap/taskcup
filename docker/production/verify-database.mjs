const database = URL.parse(process.env.DATABASE_URL ?? '');
const supported = database && ['postgresql:','postgres:'].includes(database.protocol) && database.hostname;
const modes = database?.searchParams.getAll('sslmode');
if (!supported || modes.length !== 1 || modes[0] !== 'verify-full' ||
    database.searchParams.has('ssl') || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
  console.error('Taskcup requires a PostgreSQL URL with exactly one sslmode=verify-full and enabled TLS verification.');
  process.exitCode = 1;
}
