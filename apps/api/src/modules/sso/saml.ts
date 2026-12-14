import {Controller, Get, Header, HttpCode, Inject, Post, Req, Res} from '@nestjs/common';
import {SAML, ValidateInResponseTo, type Profile} from '@node-saml/node-saml';
import {DOMParser, type Element} from '@xmldom/xmldom';
import {randomBytes} from 'node:crypto';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {taskcupRecord,urlCheck,idSchema} from '@taskcup/shared';
import {AccessService,AdminVerificationEndpoint, Database, parse, Public, Require, SessionOnly, SignedPublic, UnscopedParams, ApiError, tokenHash,type ActorRequest} from '../../core';
import {ApiBody, ApiBodyMediaType, ApiMediaType, ApiParam, ApiResponse} from '../../core/api-schema';
import {clientAddress} from '../../core/client-address';
import {admitLoginStep, loginAddressHash, LoginIpAdmission, recoverLoginIp, type LoginRequest} from '../../core/login-admission';
import {SecretStore} from '../secrets';
import {Federation, finishFederationResponse, rejected, type Provider} from './federation';
import {SamlCache} from './saml-cache';
import {samlClockSkewMs,validateSamlMaterial} from './saml-config';
import {ssoCallback} from './callback';
import {beginReauthentication,completeReauthentication,reauthInput,type Reauthentication} from './reauth';

const postBinding = z.object({
  RelayState:z.string().regex(/^[a-f0-9]{64}$/),SAMLResponse:z.string().min(4).max(95000).regex(/^[a-zA-Z0-9+/=\r\n]+$/),
}).strict();
const emptyStart = z.object({}).strict().optional();
const samlNS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const protocolNS = 'urn:oasis:names:tc:SAML:2.0:protocol';
const signatureNS = 'http://www.w3.org/2000/09/xmldsig#';
const lifetime = 5*60_000;

function paths(id:string) {
  const base = new URL('/api/sso/saml/'+id+'/',process.env.APP_ORIGIN ?? 'http://localhost:5173');
  return {callback:base.href+'callback',metadata:base.href+'metadata',secure:base.protocol==='https:'};
}

function cookie(id:string,state:string) {
  return (paths(id).secure?'__Host-':'')+'taskcup_saml_'+tokenHash(state).slice(0,32);
}

function root(xml:string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw rejected();
  const doc = new DOMParser({onError:()=>{throw rejected();}}).parseFromString(xml,'application/xml');
  const node = doc.documentElement;
  if (!node) throw rejected();
  return node;
}

function children(node:Element,namespace:string,name:string) {
  return Array.from(node.children).filter(child=>child.namespaceURI===namespace && child.localName===name);
}

function modernSignatures(node:Element) {
  const accepted = [
    'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256','http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
    'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1','http://www.w3.org/2001/04/xmldsig-more#rsa-sha384',
    'http://www.w3.org/2001/04/xmlenc#sha256','http://www.w3.org/2001/04/xmlenc#sha512',
    'http://www.w3.org/2001/04/xmldsig-more#sha384',
  ];
  for (const signature of Array.from(node.getElementsByTagNameNS(signatureNS,'Signature'))) {
    for (const tag of ['SignatureMethod','DigestMethod']) {
      for (const element of Array.from(signature.getElementsByTagNameNS(signatureNS,tag))) {
        if (!accepted.includes(element.getAttribute('Algorithm') ?? '')) throw rejected();
      }
    }
  }
}

function responseEnvelope(xml:string,endpoint:string) {
  const node = root(xml);
  if (node.namespaceURI!==protocolNS || node.localName!=='Response' || node.getAttribute('Version')!=='2.0' ||
      !node.getAttribute('InResponseTo')) throw rejected();
  const assertions = ['Assertion','EncryptedAssertion'];
  if (assertions.flatMap(name=>children(node,samlNS,name)).length!==1 ||
      assertions.flatMap(name=>Array.from(node.getElementsByTagNameNS(samlNS,name))).length!==1 ||
      node.getElementsByTagNameNS(protocolNS,'Response').length) throw rejected();
  const destination = node.getAttribute('Destination');
  if ((destination || children(node,signatureNS,'Signature').length) && destination!==endpoint) throw rejected();
  const status = children(node,protocolNS,'Status');
  if (status.length!==1 || children(status[0]!,protocolNS,'StatusCode')[0]?.getAttribute('Value')!=='urn:oasis:names:tc:SAML:2.0:status:Success') throw rejected();
  modernSignatures(node);
  const methods = Array.from(node.getElementsByTagNameNS('http://www.w3.org/2001/04/xmlenc#','EncryptionMethod'));
  for (const method of methods) {
    const allowed = ['http://www.w3.org/2009/xmlenc11#aes256-gcm','http://www.w3.org/2009/xmlenc11#aes128-gcm',
      'http://www.w3.org/2001/04/xmlenc#aes128-cbc','http://www.w3.org/2001/04/xmlenc#aes256-cbc',
      'http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p','http://www.w3.org/2009/xmlenc11#rsa-oaep'];
    if (!allowed.includes(method.getAttribute('Algorithm') ?? '')) throw rejected();
  }
  return {requestId:node.getAttribute('InResponseTo')!,
    requireSignedEnvelope:methods.some(method=>method.getAttribute('Algorithm')?.endsWith('-cbc'))};
}

function claims(profile:Profile,config:Provider['config'],callback:string,requestId:string,clockSkewMs:number) {
  // Only the assertion returned by the signature verifier supplies identity attributes.
  const assertion = root(profile.getAssertionXml?.() ?? '');
  const authn = children(assertion,samlNS,'AuthnStatement');
  if (assertion.localName!=='Assertion' || assertion.namespaceURI!==samlNS || profile.issuer!==config.entityId ||
    !authn.length) throw rejected();
  modernSignatures(assertion);
  const subjects = children(assertion,samlNS,'Subject');
  if (subjects.length!==1) throw rejected();
  const names = children(subjects[0]!,samlNS,'NameID');
  if (names.length!==1 || !names[0]!.textContent || names[0]!.textContent!==profile.nameID) throw rejected();
  const now = Date.now();
  const bearer = children(subjects[0]!,samlNS,'SubjectConfirmation').some(c=>
    c.getAttribute('Method')==='urn:oasis:names:tc:SAML:2.0:cm:bearer' && children(c,samlNS,'SubjectConfirmationData').some(d=>
      d.getAttribute('Recipient')===callback && d.getAttribute('InResponseTo')===requestId &&
      (!d.hasAttribute('NotBefore') || Date.parse(d.getAttribute('NotBefore')!)<=now+clockSkewMs) &&
      Date.parse(d.getAttribute('NotOnOrAfter') ?? '')>now-clockSkewMs));
  if (!bearer) throw rejected();
  const attributes = taskcupRecord(z.string(),z.unknown()).parse(profile.attributes);
  const email = z.string().parse(attributes[config.emailAttribute ?? 'mail']);
  const name = z.string().parse(attributes[config.nameAttribute ?? 'displayName'] ?? email);
  const roles = attributes[config.groupsAttribute ?? 'groups'];
  const groups = roles === undefined ? [] : z.array(z.string()).parse(typeof roles==='string'?[roles]:roles);
  return {identity:{subject:profile.nameID,email,name,groups},authenticatedAt:authn.length===1
    ? Date.parse(authn[0]!.getAttribute('AuthnInstant') ?? '') : NaN};
}

@Controller('sso/saml/:providerId')
export class SamlController {
  constructor(@Inject(Database) private readonly db:Database, @Inject(Federation) private readonly federation:Federation,
    @Inject(AccessService) private readonly access:AccessService,@Inject(SecretStore) private readonly store:SecretStore) {}

  private async instance(provider:Provider,cacheProvider:SamlCache,requireSignedEnvelope=false,forceAuthn=false) {
    const config = provider.config;
    const secret = await this.store.read(this.db.pool,{namespace:'sso',reference:provider.id});
    const certificates = validateSamlMaterial(config,secret,true);
    const {callback,metadata} = paths(provider.id);
    return new SAML({callbackUrl:callback,issuer:metadata,audience:metadata,entryPoint:config.entryPoint,
      idpIssuer:config.entityId,idpCert:certificates,decryptionPvk:secret!,privateKey:secret!,
      publicCert:config.spCertificate!,signMetadata:true,signatureAlgorithm:'sha256',digestAlgorithm:'sha256',
      // Node-SAML requires a valid signature covering the assertion in either supported IdP signing mode.
      wantAuthnResponseSigned:requireSignedEnvelope,wantAssertionsSigned:false,validateInResponseTo:ValidateInResponseTo.always,
      rejectReplayedAssertions:true,cacheProvider,requestIdExpirationPeriodMs:lifetime,maxAssertionAgeMs:lifetime,
      acceptedClockSkewMs:samlClockSkewMs(config),forceAuthn,identifierFormat:null,disableRequestedAuthnContext:true});
  }

  @Public() @Get('metadata') @UnscopedParams('providerId') @ApiMediaType('application/samlmetadata+xml')
  @Header('Content-Type','application/samlmetadata+xml')
  async metadata(@ApiParam('providerId',idSchema) id:string) {
    const provider = await this.federation.provider(id,'saml');
    const instance = await this.instance(provider,new SamlCache(this.db,provider,'',''));
    return instance.generateServiceProviderMetadata(provider.config.spCertificate!,provider.config.spCertificate);
  }

  @Public() @Post('start') @LoginIpAdmission('bootstrap') @HttpCode(200) @UnscopedParams('providerId')
  @Header('Cache-Control','no-store') @ApiResponse(z.object({url:z.string().check(urlCheck)}))
  async start(@ApiParam('providerId',idSchema) id:string, @Req() req:Request, @Res({passthrough:true}) res:Response,
    @ApiBody(emptyStart) input:unknown) {
    parse(emptyStart,input);
    return this.begin(await this.federation.provider(id,'saml'),req,res);
  }

  @Require('mfa.admin.verify') @SessionOnly() @AdminVerificationEndpoint()
  @Post('reauth') @HttpCode(200) @UnscopedParams('providerId') @Header('Cache-Control','no-store')
  @ApiResponse(z.object({url:z.string().check(urlCheck)}))
  async reauth(@ApiParam('providerId',idSchema) id:string,@ApiBody(reauthInput) input:unknown,
    @Req() req:ActorRequest,@Res({passthrough:true}) res:Response) {
    const {returnTo} = parse(reauthInput,input) ?? {returnTo:'/admin/sso'};
    const provider = await this.federation.provider(id,'saml');
    return this.begin(provider,req,res,await beginReauthentication(this.db,provider,req.actor,returnTo));
  }

  private async begin(provider:Provider,req:Request,res:Response,reauth?:Reauthentication) {
    const state = randomBytes(32).toString('hex');
    const browser = randomBytes(32).toString('hex');
    const {secure} = paths(provider.id);
    const address = loginAddressHash(await clientAddress(req));
    const allowed = await this.db.transaction(async ({client})=>{
      await client.query('DELETE FROM sso_requests WHERE expires_at<=statement_timestamp()');
      await client.query('DELETE FROM login_limits WHERE expires_at<=statement_timestamp()');
      const {rows:[row]} = await client.query<{attempts:number}>(`
        INSERT INTO login_limits(bucket,attempts,expires_at) VALUES($1,1,statement_timestamp()+interval '5 minutes')
        ON CONFLICT(bucket) DO UPDATE SET attempts=least(101,login_limits.attempts+1) RETURNING attempts`, ['saml:'+address]);
      return row!.attempts<=100;
    });
    if (!allowed) throw new ApiError(429,'RATE_LIMITED','Too many sign-in requests');
    const instance = await this.instance(provider,new SamlCache(this.db,provider,state,browser,reauth),false,!!reauth);
    const url = await instance.getAuthorizeUrlAsync(state,{});
    res.cookie(cookie(provider.id,state),browser,{httpOnly:true,secure,sameSite:secure?'none':'lax',path:'/',maxAge:lifetime});
    return {url};
  }

  @SignedPublic() @Post('callback') @LoginIpAdmission('credential') @HttpCode(303) @UnscopedParams('providerId')
  @ApiResponse(z.void()) @ApiBodyMediaType('application/x-www-form-urlencoded')
  callback(@ApiParam('providerId',idSchema) id:string,@ApiBody(postBinding) input:unknown,
    @Req() req:LoginRequest,@Res() res:Response) {
    const providerId = parse(idSchema,id);
    return ssoCallback(res,()=>this.complete(providerId,input,req,res));
  }

  private async complete(id:string,input:unknown,req:LoginRequest,res:Response) {
    await admitLoginStep(this.db.pool,req,'sso:saml-callback',100);
    if (!req.is('application/x-www-form-urlencoded')) throw rejected();
    const {RelayState,SAMLResponse} = parse(postBinding,input);
    const provider = await this.federation.provider(id,'saml');
    const name = cookie(provider.id,RelayState);
    const prefix = name+'=';
    const browser = req.get('cookie')?.split(';').map(s=>s.trim()).find(s=>s.startsWith(prefix))?.slice(prefix.length);
    if (!browser || !/^[a-f0-9]{64}$/.test(browser)) throw rejected();
    const {callback:endpoint,secure} = paths(provider.id);
    res.clearCookie(name,{path:'/',httpOnly:true,secure,sameSite:secure?'none':'lax'});
    const cache = new SamlCache(this.db,provider,RelayState,browser);
    const {identity,authenticatedAt} = await this.validate(provider,cache,SAMLResponse,endpoint);
    if (cache.completedReauth) {
      await completeReauthentication(this.db,this.access,provider,cache.completedReauth,identity,authenticatedAt);
      return res.redirect(303,cache.completedReauth.returnTo);
    }
    const options={ip:await clientAddress(req),userAgent:req.get('user-agent')};
    const login=await recoverLoginIp(req,limit=>this.federation.login(provider,identity,options,limit));
    return finishFederationResponse(res,login);
  }

  private async validate(provider:Provider,cache:SamlCache,SAMLResponse:string,endpoint:string) {
    try {
      const {requestId,requireSignedEnvelope} = responseEnvelope(Buffer.from(SAMLResponse,'base64').toString('utf8'),endpoint);
      const instance = await this.instance(provider,cache,requireSignedEnvelope);
      const {profile,loggedOut} = await instance.validatePostResponseAsync({SAMLResponse});
      if (!profile || loggedOut) throw rejected();
      return claims(profile,provider.config,endpoint,requestId,samlClockSkewMs(provider.config));
    } catch {
      throw rejected();
    }
  }
}
