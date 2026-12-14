import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';

export const mailAddressSchema = z.string().trim().max(254).email();
export const mailHostSchema = z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9.:\[\]-]+$/);
export const mailPortSchema = taskcupNumber().int().min(1).max(65535);
export const mailPasswordSchema = z.string().min(1).max(4096).optional();
