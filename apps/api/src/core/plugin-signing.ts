import { hkdfSync } from 'node:crypto';

export function pluginSigningKey(root: string, purpose: 'context' | 'lifecycle' | 'webhook' | 'runtime' | 'web-trigger' | 'workflow' | 'query' | 'ui') {
  return Buffer.from(hkdfSync('sha256', root, '', 'taskcup/plugins/v1/' + purpose, 32));
}
