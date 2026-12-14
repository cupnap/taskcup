import {createPrivateKey, X509Certificate} from 'node:crypto';
import {ApiError} from '../../core';
import type {Provider} from './federation';

export const samlClockSkewMs = (config:Provider['config']) => (config.clockSkewSeconds ?? 60)*1000;

export function validateSamlMaterial(config:Provider['config'], secret:string|null,allowExpiredIdp=false) {
  try {
    const pem = /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/;
    const idp = [config.certificate!,...(config.secondaryCertificate ? [config.secondaryCertificate] : [])];
    if (![...idp,config.spCertificate].every(value=>value && pem.test(value.trim()))) throw Error();
    const sp = new X509Certificate(config.spCertificate!);
    const keys = idp.map(certificate=>({certificate,parsed:new X509Certificate(certificate)}));
    const supported = (c:X509Certificate) => c.publicKey.asymmetricKeyType==='rsa' &&
      (c.publicKey.asymmetricKeyDetails?.modulusLength ?? 0)>=2048;
    const current = (c:X509Certificate) => Date.parse(c.validFrom)<=Date.now() && Date.parse(c.validTo)>Date.now();
    const trusted = keys.filter(c=>current(c.parsed)).map(c=>c.certificate);
    if (!secret || !sp.checkPrivateKey(createPrivateKey(secret)) || !supported(sp) || !current(sp) ||
      keys.some(c=>!supported(c.parsed)) || !trusted.length || (!allowExpiredIdp && trusted.length!==keys.length)) throw Error();
    const endpoint = new URL(config.entryPoint!);
    if (endpoint.protocol!=='https:' || endpoint.username || endpoint.password || endpoint.hash ||
      !config.entityId?.trim()) throw Error();
    return trusted;
  } catch {
    throw new ApiError(400,'INVALID_INPUT','Provide an HTTPS sign-in URL, IdP certificate and matching SP certificate and RSA private key');
  }
}
