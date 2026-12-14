import { taskcupRecord, taskcupNumber } from '@taskcup/shared';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const family = z.string().min(1);
const schema = z.object({
  postgresql:z.object({major:taskcupNumber().int().positive()}),
  currentFamily:family,
  releases:z.array(z.object({
    family,
    introducedBy:z.string().regex(/^\d{4}_[a-z0-9_]+\.sql$/).nullable(),
    rollingTo:z.array(family),
    maintenanceTo:z.array(family),
  })).nonempty(),
  rollingMigrations:taskcupRecord(z.string(),z.literal('expand')),
  supersededMigrations:z.array(z.string()).default([]),
});
const path = resolve(__dirname,'../../../../docker/production/release-compatibility.json');
const matrix = schema.parse(JSON.parse(readFileSync(path,'utf8')));
const {currentFamily, releases, rollingMigrations} = matrix;
const superseded = new Set(matrix.supersededMigrations);
// The manifest lists the successive release families in migration order.
const newestFirst = [...releases].reverse();

export const supportedPostgresMajor = matrix.postgresql.major;

function installedRelease(applied: ReadonlySet<string>) {
  return newestFirst.find(release=>release.introducedBy===null || applied.has(release.introducedBy));
}

export function assertRollingUpgrade(applied: ReadonlySet<string>) {
  if (!applied.size) throw Error('Rolling migration requires an initialized database');
  const source = installedRelease(applied);
  if (!source) throw Error('Rolling migration could not identify the installed release');
  if (source.rollingTo.includes(currentFamily)) return;
  const transition = 'Rolling upgrade from '+source.family+' to '+currentFamily;
  if (source.maintenanceTo.includes(currentFamily)) throw Error(transition+' requires maintenance');
  throw Error(transition+' is not supported');
}

export function assertRollingMigration(file:string) {
  if (rollingMigrations[file]!=='expand') throw Error('Not approved for rolling migration: '+file);
}

// Image families allowed on the migrated schema: its own and every family
// that may roll to it. Older images read this list from the database.
export function compatibleImages(applied: ReadonlySet<string>) {
  const installed = installedRelease(applied)?.family;
  return releases.filter(release=>release.family===installed || !!installed && release.rollingTo.includes(installed))
    .map(release=>release.family);
}

type Admission = {family?:string; known:ReadonlySet<string>; applied:ReadonlySet<string>; admitted:readonly string[] | null};

export function assertImageAdmitted({family=currentFamily,known,applied,admitted}:Admission) {
  const newer = [...applied].filter(name=>!known.has(name) && !superseded.has(name)).sort();
  if (!newer.length || admitted?.includes(family)) return;
  throw Error('Release '+family+' cannot run on a database migrated by a newer release ('+newer.at(-1)+
    '). Deploy a compatible image or restore the pre-upgrade snapshot.');
}
