import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';

const entrypoint = readFileSync(new URL('../../apps/api/src/main.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(entrypoint, {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
});

for (const [options, expected] of [[{TASKCUP_BIND_HOST: '127.0.0.1'}, '127.0.0.1'], [{}, '0.0.0.0']]) {
  test('API listens on ' + expected, async () => {
    const server = createServer();
    const cluster = {beginDrain: async () => {}};
    const app = {
      get: () => cluster,
      listen(port, host) {
        server.listen(port, host);
        return once(server, 'listening');
      },
      close: () => new Promise(resolve => server.close(resolve)),
    };
    const dependencies = {
      '@nestjs/common': {},
      'node:timers/promises': {setTimeout: async () => {}},
      './bootstrap': {createApp: async () => app},
      './core/cluster': {},
      './core/database': {registerDatabaseConnectionCheck: () => () => {}},
      './core/database-transport': {withDatabaseShutdown: (_signal, work) => work()},
      './core/errors': {},
      './modules/site-export/archive-storage': {configureActiveAttachmentDirectory: async () => undefined},
    };
    const env = Object.assign(new EventEmitter(), {env: {PORT: '0', ...options}});
    runInNewContext(outputText, {
      AbortController, AbortSignal, exports: {}, process: env, setTimeout, clearTimeout, clearInterval,
      require: name => dependencies[name],
    });
    try {
      await once(server, 'listening');
      assert.equal(server.address().address, expected);
    } finally {
      const closed = once(server, 'close');
      env.emit('SIGTERM');
      await closed;
    }
  });
}
