import type {INestApplication} from '@nestjs/common';
import {ZoomProvider} from '../../src/modules/incidents/zoom-provider';

export function routeZoomToFixture(app:INestApplication,fixture:string) {
  let provider:ZoomProvider;
  try {
    provider=app.get(ZoomProvider);
  } catch (error) {
    // The red overlay runs the previous provider on the same local fixture.
    if (process.env.TASKCUP_TEST_ZOOM_URL===fixture) return app;
    throw error;
  }
  const outbound=provider.outbound;
  const request=outbound.request.bind(outbound);
  outbound.request=(raw,options)=>{
    const url=new URL(raw);
    if (url.origin!=='https://zoom.us' && url.origin!=='https://api.zoom.us') return request(raw,options);
    return request(fixture+url.pathname+url.search,options);
  };
  return app;
}
