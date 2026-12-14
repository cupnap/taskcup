import {createCipheriv,createECDH,hkdfSync,randomBytes} from 'node:crypto';
import type {AppLocale} from '@taskcup/shared';
import type {OutboundOptions} from '../../core/outbound';
import type {PushDestination} from './devices';

const legacyWorkerLanguages = new Set<AppLocale>(['en', 'ru']);

function encrypt(destination:PushDestination,payload:Buffer) {
  // RFC 8291 section 3: combine the authenticated ECDH exchange with
  // the per-message content key and nonce derived from a fresh salt.
  const subscriberKey = Buffer.from(destination.p256dh,'base64url');
  const auth = Buffer.from(destination.auth,'base64url');
  const sender = createECDH('prime256v1');
  const senderKey = sender.generateKeys();
  const salt = randomBytes(16);
  const keyContext = Buffer.concat([Buffer.from('WebPush: info\0'),subscriberKey,senderKey]);
  const keyingMaterial = Buffer.from(hkdfSync('sha256',sender.computeSecret(subscriberKey),auth,keyContext,32));
  const contentKey = Buffer.from(hkdfSync('sha256',keyingMaterial,salt,'Content-Encoding: aes128gcm\0',16));
  const nonce = Buffer.from(hkdfSync('sha256',keyingMaterial,salt,'Content-Encoding: nonce\0',12));
  const cipher = createCipheriv('aes-128-gcm',contentKey,nonce);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(4096);
  header[4] = senderKey.length;
  const lastRecord = Buffer.concat([payload,Buffer.from([2])]);
  return Buffer.concat([salt,header,senderKey,cipher.update(lastRecord),cipher.final(),cipher.getAuthTag()]);
}

export function webPushRequest(destination:PushDestination,authorization:string,
  id:string,locale:AppLocale,topic:string,ttl:number,signal:AbortSignal):OutboundOptions {
  // Previously installed workers require a bilingual language field to read the delivery ID.
  const language = legacyWorkerLanguages.has(locale) ? locale : 'en';
  return {
    method:'POST',signal,maxRedirects:0,captureBytes:1,
    headers:{
      authorization,
      'content-encoding':'aes128gcm',
      'content-type':'application/octet-stream',
      ttl:String(ttl),
      topic,
    },
    body:encrypt(destination,Buffer.from(JSON.stringify({
      version:1,id,language,...(locale === language ? {} : {locale}),
    }))),
  };
}
