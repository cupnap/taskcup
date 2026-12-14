import {createHmac} from 'node:crypto';
import {ApiError,type Database,type Transaction} from '../../core';
import {appendAudit,clientFamily,sessionDevice} from '../../core/audit';
import {clusterSigningKey} from '../../core/pagination';

type FailureReason = 'password'|'challenge'|'throttled';
type SignIn = {userId:string|null;ip:string|null;userAgent?:string;route:string;
  event:'signedIn'|'twoFactorSignIn'|'federatedSignIn'|'directorySignIn'};
type Failure = {ip:string|null;userAgent?:string;route:string;reason:FailureReason;target:{userId:string|null;login:string|null}};
const failureEvents = {password:'signInFailed',challenge:'signInChallenged',throttled:'signInThrottled'} as const;

export async function recordSignIn(tx:Transaction,input:SignIn) {
  const {browser,os} = sessionDevice(input.userAgent);
  await appendAudit(tx.client,null,{
    actorId:input.userId,objectId:input.userId,via:input.userId?'session':'system',credentialId:null,
    projectId:null,action:'auth.sign-in',ip:input.ip,userAgent:clientFamily(input.userAgent),
    details:{method:'POST',route:input.route},subject:{event:input.event,name:null},outcome:'success',level:'base',
  });
  if (input.userId) tx.publish({type:'security-detect.sign-in',payload:{
    id:input.userId,login:null,address:input.ip,failed:false,reason:null,browser,os,
  }});
}

async function recordFailure(tx:Transaction,input:Failure) {
  const {userId,login} = input.target;
  await appendAudit(tx.client,null,{
    actorId:null,objectId:userId,via:'system',credentialId:null,projectId:null,action:'auth.sign-in',ip:input.ip,
    userAgent:clientFamily(input.userAgent),details:{method:'POST',route:input.route},
    subject:{event:failureEvents[input.reason],name:userId || !login ? null : 'login:'+login},outcome:'failure',level:'advanced',
  });
  const {browser,os} = sessionDevice(input.userAgent);
  tx.publish({type:'security-detect.sign-in',payload:{
    id:userId,login:userId ? null : login,address:input.ip,failed:true,reason:input.reason,browser,os,
  }});
}

// The target is resolved after the response is decided, so the reply never depends on whether the account exists.
async function signInTarget(db:Database,tx:Transaction,email:string|undefined) {
  if (!email) return {userId:null,login:null};
  const key = await clusterSigningKey(db,tx.client);
  const login = createHmac('sha256',key).update('security-detect.login\0'+email).digest('hex');
  const {rows:[account]} = await tx.client.query<{id:string}>('SELECT id FROM users WHERE email=$1 AND NOT service_account',[email]);
  return account ? {userId:account.id,login:null} : {userId:null,login};
}

function failureReason(error:unknown):FailureReason|undefined {
  if (!(error instanceof ApiError)) return;
  const status = error.getStatus();
  if (status===401) return 'password';
  if (status===429) return 'throttled';
  const body = error.getResponse();
  if (status===400 && typeof body==='object' && body && 'error' in body &&
    (body.error as {code?:unknown}).code==='CAPTCHA_REQUIRED') return 'challenge';
}

export async function auditSignInFailure<T>(db:Database,input:{ip:string|null;userAgent?:string;route:string;email?:string},
  attempt:()=>Promise<T>) {
  try {
    return await attempt();
  } catch (error) {
    const reason = failureReason(error);
    if (reason) await db.transaction(async tx=>recordFailure(tx,{...input,reason,target:await signInTarget(db,tx,input.email)}));
    throw error;
  }
}
