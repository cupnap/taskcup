export function canonicalRecording(value:unknown) {
  if (typeof value!=='string' || value.length>2048 || !URL.canParse(value)) return null;
  const url=new URL(value);
  const id=/^\/(?:share|embed)\/([a-f0-9]{32})$/i.exec(url.pathname)?.[1];
  if (!id || !['https://loom.com','https://www.loom.com'].includes(url.origin) || url.username || url.password) return null;
  return 'https://www.loom.com/share/'+id.toLowerCase();
}
