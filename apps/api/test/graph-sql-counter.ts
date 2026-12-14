import {AsyncLocalStorage} from 'node:async_hooks';
import type {IncomingMessage, Server, ServerResponse} from 'node:http';
import {Client, Pool} from 'pg';
import {createApp} from '../src/bootstrap';

type ClientQuery = (client:Client, args:unknown[])=>void;

// Observe the SQL issued while the application serves matching HTTP requests.
// A client hook runs before the statement on the same connection and session.
export function requestSqlCapture(matches:(request:IncomingMessage)=>boolean, beforeClientQuery?:ClientQuery) {
  const active = new AsyncLocalStorage<boolean>();
  const statements:unknown[] = [];
  const original = Client.prototype.query;
  const pooled = Pool.prototype.query;
  // Pool.query may dispatch through another request's connection callback.
  // Count its call site and suppress its internal Client.query.
  Pool.prototype.query = function (this:Pool, ...args:unknown[]) {
    if (active.getStore()) statements.push(args[0]);
    return active.run(false,()=>Reflect.apply(pooled,this,args));
  };
  Client.prototype.query = function (this:Client, ...args:unknown[]) {
    if (active.getStore()) {
      statements.push(args[0]);
      beforeClientQuery?.(this,args);
    }
    return Reflect.apply(original,this,args);
  };
  return {
    count:()=>statements.length,
    since:(index:number)=>statements.slice(index),
    original:(client:Client, text:string, values?:unknown[])=>Reflect.apply(original,client,[text,values]) as Promise<{rows:unknown[]}>,
    restore:()=>{
      Client.prototype.query=original;
      Pool.prototype.query=pooled;
    },
    makeApp:async ()=>{
      const app=await createApp();
      const server=app.getHttpServer() as Server;
      const listeners=server.listeners('request') as ((request:IncomingMessage,response:ServerResponse)=>void)[];
      // Include network policy and authentication middleware in the request, while
      // excluding database activity from unrelated outbox and maintenance workers.
      for (const listener of listeners) {
        server.off('request',listener);
        server.on('request',(request,response)=>active.run(matches(request),()=>listener.call(server,request,response)));
      }
      return app;
    },
  };
}

export function graphSqlCounter() {
  return requestSqlCapture(request=>request.method==='POST' && request.url==='/api/graphql');
}
