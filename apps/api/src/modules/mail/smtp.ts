import type {OutboundPolicyStore} from '../../core/outbound-policy';
import type { MailDeliveryError } from '@taskcup/shared';
import { ApiError } from '../../core';
import { createTransport } from 'nodemailer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { resolveOutboundSocket } from '../../core/outbound-socket';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import type {SmtpSettings} from './settings';

export class SmtpOpenError extends Error {
  constructor(readonly code: MailDeliveryError, readonly permanent: boolean) { super(code); }
}

export function smtpResponseCode(error: unknown) {
  if (error && typeof error === 'object' && 'responseCode' in error && typeof error.responseCode === 'number')
    return error.responseCode;
}

type SmtpDestination = Awaited<ReturnType<typeof resolveOutboundSocket>>;
export type SmtpSession = {
  matches(destination: SmtpDestination): boolean;
  send(to: string, message: () => Promise<Buffer>): Promise<void>;
  close(): void;
};

export async function openSmtp(db:OutboundPolicyStore, settings: SmtpSettings, signal: AbortSignal,
  idle?: SmtpSession,
): Promise<SmtpSession> {
  const target = await resolveOutboundSocket(db,settings.host,settings.port)
    .catch((error: unknown) => {
      idle?.close();
      const response = error instanceof ApiError ? error.getResponse() as {error: {code:string}} : undefined;
      if (response?.error.code === 'OUTBOUND_ADDRESS') throw new SmtpOpenError('SMTP_CONFIGURATION', true);
      throw new SmtpOpenError('SMTP_UNAVAILABLE', false);
    });
  const {address,host,port,connectMs,timeoutMs} = target;
  if (!signal.aborted && idle?.matches(target)) return idle;
  idle?.close();
  const operationDeadline = () => AbortSignal.any([signal, AbortSignal.timeout(Math.min(20_000, timeoutMs))]);
  const connectionDeadline = operationDeadline();
  connectionDeadline.throwIfAborted();
  const smtp = new SMTPConnection({
    host: address, port, secure: settings.security === 'tls', requireTLS: settings.security === 'starttls',
    connectionTimeout: connectMs, greetingTimeout: connectMs, socketTimeout: timeoutMs,
    tls: {
      servername: isIP(host) ? undefined : host,
      checkServerIdentity: (_servername, certificate) => checkServerIdentity(host, certificate),
      minVersion: 'TLSv1.2', rejectUnauthorized: true,
    },
  });
  let closed = false;
  const close = () => {
    closed = true;
    smtp.close();
  };
  // Keep listeners between operations and discard an idle socket closed by the server.
  smtp.on('error', () => { closed = true; });
  smtp.on('end', () => { closed = true; });

  function execute(deadline: AbortSignal, operation: (finish: (error?: Error | null) => void) => void) {
    return new Promise<void>((resolve, reject) => {
      deadline.throwIfAborted();
      if (closed) {
        reject(new Error('SMTP connection closed'));
        return;
      }
      const ended = () => finish(new Error('SMTP connection closed'));
      const aborted = () => {
        finish(new Error('SMTP operation timed out'));
        close();
      };
      function finish(error?: Error | null) {
        smtp.off('error', finish);
        smtp.off('end', ended);
        deadline.removeEventListener('abort', aborted);
        if (error) reject(error);
        else resolve();
      }
      smtp.once('error', finish);
      smtp.once('end', ended);
      deadline.addEventListener('abort', aborted, {once: true});
      operation(finish);
    });
  }

  let authenticating = false;
  try {
    await execute(connectionDeadline,finish => smtp.connect(finish));
    if (settings.username) {
      if (!settings.password) throw new SmtpOpenError('SMTP_CONFIGURATION', true);
      authenticating = true;
      await execute(connectionDeadline,finish => smtp.login({credentials: {user: settings.username, pass: settings.password!}}, finish));
    }
    return {
      // Apply current outbound policy and address pinning before each reuse.
      matches: next => !closed && next.host === host && next.address === address &&
        next.port === port && next.timeoutMs === timeoutMs,
      send: (to, message) => {
        const deadline = operationDeadline();
        return execute(deadline,finish => {
          const body = Readable.from((async function* () {
            deadline.throwIfAborted();
            const mime = await message();
            deadline.throwIfAborted();
            yield mime;
          })());
          smtp.send({from: settings.from, to}, body, finish);
        });
      },
      close,
    };
  } catch (error) {
    close();
    if (error instanceof SmtpOpenError) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const response = smtpResponseCode(error);
    if (authenticating && ((response !== undefined && response >= 500) || (code === 'EAUTH' && !response)))
      throw new SmtpOpenError('SMTP_AUTH', true);
    const message = error instanceof Error ? error.message : '';
    if (/^(?:ETLS|ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO)/.test(code) ||
        (code === 'ESOCKET' && /certificate|ssl routines|wrong version number/i.test(message)))
      throw new SmtpOpenError('SMTP_TLS', response === undefined || response >= 500);
    if (response !== undefined && response >= 500) throw new SmtpOpenError('SMTP_CONFIGURATION', true);
    throw new SmtpOpenError('SMTP_UNAVAILABLE', false);
  }
}

export async function composeMime(
  settings: SmtpSettings,
  options: {to: string; id: string; replyTo?: string; references: string[]; unsubscribe?: string; unsubscribeMailbox?: string | null;
    subject: string; text: string; html?: string},
) {
  const dkim = settings.domain && settings.selector && settings.privateKey ? {
    domainName: settings.domain, keySelector: settings.selector, privateKey: settings.privateKey,
    headerFieldNames: 'from:to:subject:date:message-id:reply-to:in-reply-to:references:mime-version:content-type:auto-submitted:list-unsubscribe:list-unsubscribe-post',
  } : undefined;
  const transport = createTransport({streamTransport: true, buffer: true, disableFileAccess: true, disableUrlAccess: true, dkim});
  const {to, id, replyTo, references, unsubscribe, unsubscribeMailbox, subject, text, html} = options;
  const mailto = unsubscribeMailbox && 'mailto:' + encodeURIComponent(unsubscribeMailbox).replace('%40', '@') + '?subject=unsubscribe';
  const unsubscribeLinks = [unsubscribe, mailto].filter(Boolean).map(link => '<' + link + '>').join(', ');
  const {message} = await transport.sendMail({
    from: settings.from, to, messageId: id, replyTo,
    inReplyTo: references.at(-1), references: references.length ? references : undefined,
    subject, text, html,
    headers: {
      'Auto-Submitted': 'auto-generated', 'X-Taskcup-Notification': '1',
      ...(unsubscribeLinks && {'List-Unsubscribe': unsubscribeLinks}),
      ...(unsubscribe && {'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'}),
    },
  });
  return message as Buffer;
}
