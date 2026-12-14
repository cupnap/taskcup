import {z} from 'zod';

export const bulkTaskKindSchema = z.enum(['edit','transition','move','delete','archive','watch','unwatch','create']);
