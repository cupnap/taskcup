const { readdirSync } = require('node:fs');

const root = 'apps/api/src/modules';
const modules = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory());
module.exports = {
  forbidden: modules.map(({ name }) => {
    const path = root + '/' + name + '/';
    return {
      name: 'public-api-' + name, severity: 'error',
      from: { path: '^' + root + '/', pathNot: '^' + path },
      to: { path: '^' + path, pathNot: '^' + path + 'index\\.ts$' },
    };
  }),
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName:require('node:path').resolve('apps/api/tsconfig.json') },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { extensions: ['.ts','.tsx','.js','.json'] },
  },
};
