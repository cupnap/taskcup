// Single-line text from a source, safe for PostgreSQL and within a field limit counted in UTF-16 units as Taskcup schemas do.
export const cleanLine=(text:string)=>text.replace(/[\0\p{Cs}\p{Cc}]/gu,' ').trim();
export const fitLine=(text:string,limit:number)=>cleanLine(text).slice(0,limit).replace(/\p{Cs}$/u,'').trim();
