import {createServer,request} from 'node:http';
import {test} from './fixtures';

export const pwaTest = test.extend({
  baseURL:async ({baseURL}, use) => {
    const upstream = new URL(baseURL!);
    // Chromium treats the browser container's loopback origin as trustworthy.
    const proxy = createServer((incoming,outgoing) => {
      const peer = request({
        hostname:upstream.hostname,port:upstream.port,path:incoming.url,method:incoming.method,
        headers:{...incoming.headers,host:upstream.host,...(incoming.headers.origin && {origin:upstream.origin})},
      },result=>{
        outgoing.writeHead(result.statusCode ?? 502,result.headers);
        result.pipe(outgoing);
      });
      peer.on('error',()=>{
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      });
      incoming.pipe(peer);
    });
    await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
    const address = proxy.address();
    if (!address || typeof address==='string') throw Error('PWA test proxy did not bind');
    try {
      await use('http://127.0.0.1:'+address.port);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>(resolve=>proxy.close(()=>resolve()));
    }
  },
});
