export async function projectArchiveTrailer(file:Blob):Promise<unknown> {
  // Both protocol trailers fit in the tail even when the archive contains large attachments.
  const tail = (await file.slice(-4096).text()).trimEnd();
  try { return JSON.parse(tail.slice(tail.lastIndexOf('\n')+1)) as unknown; }
  catch { return undefined; }
}
