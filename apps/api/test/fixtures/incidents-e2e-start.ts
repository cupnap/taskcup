import {createApp} from '../../src/bootstrap';
import {routeZoomToFixture} from './zoom-fixture';

async function main() {
  const app=routeZoomToFixture(await createApp(),'https://incidents-fixture:9444');
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT??3000),'0.0.0.0');
}

void main();
