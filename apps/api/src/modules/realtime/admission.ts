import type {ServerOptions} from 'socket.io';
import type {AccessService, Database} from '../../core';
import {networkAllowed} from '../../core/data-policy';
import {demoMode, demoSettings} from '../../core/demo-mode';
import {isBrowserOrigin} from './browser-origin';

export function socketAdmission(db: Database, access: AccessService, connected: () => number):
  Pick<ServerOptions,'allowRequest'|'maxHttpBufferSize'> {
  const demo = demoMode();
  const limit = demo ? demoSettings().capacity * 4 : Infinity;
  return {
    maxHttpBufferSize: demo ? 16_384 : 1_000_000,
    allowRequest(request, accept) {
      if (!isBrowserOrigin(request) || connected() >= limit) {
        accept(null,false);
        return;
      }
      void (async () => {
        if (demo && !await access.authenticate(request.headers.cookie,false)) return false;
        return networkAllowed(db.pool,request);
      })().then(allowed => accept(null,allowed && connected()<limit)).catch(() => accept(null,false));
    },
  };
}

export function demoSocketLimit(userId: string, sockets: Iterable<{data:{userId?:string}}>) {
  if (!demoMode()) return false;
  let sameUser = 0;
  for (const socket of sockets) if (socket.data.userId === userId && ++sameUser >= 4) return true;
  return false;
}
