import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {};
export const events = {
  'security-verification.delivery.requested': z.object({id:idSchema}),
};
