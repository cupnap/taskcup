import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';

export const siteText = (limit: number) => z.string().trim().min(1).max(limit).regex(/^[^\0\p{Cs}]*$/u);
export const siteVersionSchema = taskcupNumber().int().positive().max(2147483647);
const onboardingLink = z.string().max(2048).regex(/^[^\s\\\u0000-\u001f\u007f]+$/u).refine(value => {
  if (/^\/(?!\/)/.test(value)) return true;
  try {
    const url = new URL(value);
    return /^https:\/\//i.test(value) && url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
});
export const onboardingStep = z.object({
  title: siteText(120),
  message: siteText(4000),
  link: onboardingLink.optional(),
}).strict();
