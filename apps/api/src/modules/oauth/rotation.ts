import {createHmac} from 'node:crypto';

// Both inputs are needed to recover the pair. A database dump contains only the nonce and token hashes.
export function rotatedPair(parent:string,nonce:Buffer) {
  const derive=(prefix:string)=>prefix+'_'+createHmac('sha256',nonce)
    .update('taskcup.oauth.rotation.v1:'+prefix+':'+parent).digest('base64url');
  return {access:derive('toa'),refresh:derive('tor')};
}

export function refreshOverlapSeconds() {
  const seconds=Number(process.env.OAUTH_REFRESH_REUSE_SECONDS??30);
  if (!Number.isSafeInteger(seconds) || seconds<0 || seconds>2147483647) throw Error('Invalid OAUTH_REFRESH_REUSE_SECONDS');
  return seconds;
}
