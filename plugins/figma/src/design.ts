export type Design = {fileKey:string; nodeId:string|null; url:string; globalId:string};

const nodeIdPattern=/^[0-9]{1,12}:[0-9]{1,12}$/;
const designPath=/^\/(?:design|file)\/([A-Za-z0-9]{8,64})(?:\/[^/]+)?\/?$/;

export function designFromUrl(value:unknown):Design|null {
  if (typeof value!=='string' || value.length>2048) return null;
  try {
    const parsed=new URL(value);
    if (!['https://www.figma.com','https://figma.com'].includes(parsed.origin) || parsed.username || parsed.password) return null;
    const fileKey=designPath.exec(parsed.pathname)?.[1];
    if (!fileKey) return null;
    const ids=parsed.searchParams.getAll('node-id');
    const nodeId=ids[0]?.replace('-',':')??null;
    if (ids.length>1 || (nodeId!==null && !nodeIdPattern.test(nodeId))) return null;
    const url='https://www.figma.com/design/'+fileKey+(nodeId?'?node-id='+nodeId.replace(':','-'):'');
    return {fileKey,nodeId,url,globalId:'figma:'+fileKey+(nodeId?':'+nodeId:'')};
  } catch {return null;}
}

export function previewUrl(design:Design,theme:'light'|'dark'):string {
  const target=new URL('https://embed.figma.com/design/'+design.fileKey);
  target.searchParams.set('embed-host','taskcup');
  if (design.nodeId) target.searchParams.set('node-id',design.nodeId.replace(':','-'));
  target.searchParams.set('theme',theme);
  return target.href;
}
