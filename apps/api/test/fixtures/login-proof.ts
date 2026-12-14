import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {solveLoginProof, type CaptchaChallenge} from '@taskcup/shared';

const solver = `const {parentPort, workerData} = require('node:worker_threads');
const {solveLoginProof} = require('@taskcup/shared/proof-of-work');
parentPort.postMessage(solveLoginProof(workerData.salt, workerData.difficulty));`;

// The test server shares this process, so solving runs on a worker thread to keep its sockets serviced.
export function solveProof(salt: string, difficulty: number) {
  return new Promise<number>((resolve, reject) => {
    const worker = new Worker(solver, {eval:true, workerData:{salt, difficulty}});
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

export async function solveChallenge(challenge: CaptchaChallenge) {
  return {challenge:challenge.challenge, nonce:await solveProof(challenge.salt, challenge.difficulty)};
}

export async function issuedChallenge(res: Response) {
  const text = await res.text();
  assert.equal(res.status, 201, text);
  return JSON.parse(text) as CaptchaChallenge;
}

export async function submitSiteAccessRequest(
  request: (path: string, method: string, body: unknown) => Promise<Response>,
  input: {name:string;email:string},
) {
  const captcha = await solveChallenge(await issuedChallenge(await request('/access-requests/captcha','POST',{email:input.email})));
  return request('/access-requests','POST',{...input,captcha});
}

export function referencePrefix(salt: string, nonce: number) {
  return createHash('sha256').update(salt + ':' + nonce).digest().readUInt32BE(0);
}

export function solverHashRate(milliseconds = 500) {
  const salt = randomBytes(16).toString('hex');
  const started = performance.now();
  let tried = 0;
  try {
    solveLoginProof(salt, 32, count => {
      tried = count;
      if (performance.now() - started > milliseconds) throw new Error('calibrated');
    }, 1 << 14);
  } catch {}
  return tried / ((performance.now() - started) / 1000);
}
