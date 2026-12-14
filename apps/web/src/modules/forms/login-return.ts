import {idSchema} from '@taskcup/shared';
import {shareFormPath} from './paths';

const key = 'taskcup.forms.resume';
const duration = 10*60_000;

export function rememberForm(id: string) {
  if (!idSchema.safeParse(id).success) return;
  try { sessionStorage.setItem(key, JSON.stringify({id,until:Date.now()+duration})); }
  catch { /* A private browser may disable session storage. */ }
}

export function clearFormReturn() {
  try { sessionStorage.removeItem(key); }
  catch { /* A private browser may disable session storage. */ }
}

export function formReturn() {
  try {
    const saved = sessionStorage.getItem(key);
    if (saved) {
      const {id,until} = JSON.parse(saved);
      if (idSchema.safeParse(id).success && typeof until==='number' && until>Date.now()) return shareFormPath(id);
      clearFormReturn();
    }
  } catch { clearFormReturn(); }
  return undefined;
}
