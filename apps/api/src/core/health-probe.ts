export function healthProbe(method:string,path:string) {
  if (method!=='GET' && method!=='HEAD') return;
  const match=/^\/api\/health(?:\/(live|ready))?\/?$/i.exec(path);
  if (match) return match[1]?.toLowerCase() ?? 'legacy';
}
