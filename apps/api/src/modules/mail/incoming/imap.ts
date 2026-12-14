import type {OutboundPolicyStore} from '../../../core/outbound-policy';
import { ImapFlow } from 'imapflow';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { resolveOutboundSocket } from '../../../core/outbound-socket';
import { maxRawMailBytes } from './parser';

export async function imapClient(db:OutboundPolicyStore, host: string, port: number, user: string, pass: string) {
  const destination = await resolveOutboundSocket(db,host, port);
  const {address, host: server, connectMs, timeoutMs} = destination;
  const imap = new ImapFlow({
    host: address, port, secure: true, servername: isIP(server) ? undefined : server,
    auth: {user, pass}, logger: false, disableAutoIdle: true, disableCompression: true,
    connectionTimeout: connectMs, greetingTimeout: connectMs, socketTimeout: Math.min(timeoutMs, 15_000),
    maxLiteralSize: maxRawMailBytes + 1, maxLineLength: 2 * 1024 * 1024,
    maxResponseSize: maxRawMailBytes + 2 * 1024 * 1024, maxResponseTokens: 25_000,
    tls: {rejectUnauthorized: true, minVersion: 'TLSv1.2',
      checkServerIdentity: (_name, certificate) => checkServerIdentity(server, certificate)},
  });
  // SDK responses and errors can contain account details and inbound headers.
  imap.on('error', () => undefined);
  return imap;
}

export async function moveOrFlag(client: ImapFlow, uid: number, folder: string|null, created: Set<string>, assertActive: () => void) {
  const uidMode = {uid:true};
  assertActive();
  if (folder) {
    if (!created.has(folder)) {
      await client.mailboxCreate(folder);
      created.add(folder);
      assertActive();
    }
    if (client.capabilities.has('MOVE') || client.capabilities.has('UIDPLUS'))
      return !!await client.messageMove(uid, folder, uidMode);
    // Without targeted expunge, copying is safer than expunging unrelated
    // messages already flagged for deletion by another mailbox client.
    if (!await client.messageCopy(uid, folder, uidMode)) return false;
    assertActive();
  }
  const flags = client.mailbox && client.mailbox.permanentFlags;
  const processed = '$TaskcupProcessed';
  return client.messageFlagsAdd(uid, !flags || flags.has('\\*') || flags.has(processed) ? [processed] : ['\\Seen'], uidMode);
}
