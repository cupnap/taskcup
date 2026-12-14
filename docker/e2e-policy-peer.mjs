// A second read-only client address for the product's network policy browser test.
import {createServer, request} from 'node:http';

createServer((incoming, response)=>{
  if (incoming.url==='/health') return response.writeHead(204).end();
  let url;
  try { url=new URL(incoming.url); } catch { return response.writeHead(400).end(); }
  if (!['GET','HEAD'].includes(incoming.method)||url.origin!=='http://web:5173')
    return response.writeHead(403).end();
  const upstream=request(url,{method:incoming.method,headers:incoming.headers},result=>{
    response.writeHead(result.statusCode,result.headers);
    result.pipe(response);
  });
  upstream.on('error',()=>{if (!response.headersSent) response.writeHead(502);response.end();});
  upstream.end();
}).listen(3100,'0.0.0.0');
