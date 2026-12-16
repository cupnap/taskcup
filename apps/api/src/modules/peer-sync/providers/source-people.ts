import {z} from 'zod';
import type {SourcePerson} from '../project-source';

// A word written as an address, with the brackets or quotes people put around one. A handle such as "(@oleg)" is not an address.
const address=/^[<([{"']*[^\s@<([{"'][^\s@]*@+[^\s@]/u;
const email=z.string().email().max(254);

export function withoutAddress(name:string|null|undefined) {
  const value=name?.trim()??'';
  if (!value.includes('@')) return value;
  const kept=value.split(/\s+/u).filter(word=>!address.test(word)).join(' ');
  return /[\p{L}\p{N}]/u.test(kept)?kept:'';
}

// Every reader of an issue sees names, while sources let people hide their address. The first candidate that still
// names the person without an address is shown, and the source identifier otherwise.
export function visibleName(id:string,...candidates:(string|null|undefined)[]) {
  for (const candidate of [...candidates,id]) {
    const name=withoutAddress(candidate);
    if (name) return name;
  }
  return 'User';
}

export function sourcePerson({id,names,email:raw,active}:{id:string;names:readonly (string|null|undefined)[];email?:string|null;active:boolean}):SourcePerson {
  const matched=email.safeParse(raw);
  return {id,name:visibleName(id,...names),active,...matched.success&&{email:matched.data}};
}
