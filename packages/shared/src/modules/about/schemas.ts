import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {clusterNodeStateSchema, clusterStatusSchema} from '../cluster/schemas';

export const aboutSchema = z.object({
  // Null in a build made without a release version.
  version:z.string().nullable(),
  releasedAt:z.string().check(dateTimeCheck).nullable(),
});
export const aboutSystemSchema = z.object({
  servers:z.array(z.object({version:z.string().nullable(),state:clusterNodeStateSchema})),
  database:clusterStatusSchema.shape.database.extend({updatedAt:z.string().check(dateTimeCheck).nullable()}),
});

export type About = z.infer<typeof aboutSchema>;
export type AboutSystem = z.infer<typeof aboutSystemSchema>;
