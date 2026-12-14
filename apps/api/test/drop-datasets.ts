import { dropDatasets } from './database-templates';

void dropDatasets(process.env.DATABASE_URL ?? '').catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
