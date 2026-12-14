import {solveLoginProof} from '@taskcup/shared/proof-of-work';

export type ProofTask = {salt: string; difficulty: number};
export type ProofReply = {tried: number} | {nonce: number} | {error: string};

const reportIntervalMs = 100;
const reply = (message: ProofReply) => postMessage(message);

addEventListener('message', ({data}: MessageEvent<ProofTask>) => {
  let reported = performance.now();
  try {
    reply({nonce:solveLoginProof(data.salt, data.difficulty, tried => {
      const now = performance.now();
      if (now - reported < reportIntervalMs) return;
      reported = now;
      reply({tried});
    }, 1 << 14)});
  } catch (error) {
    reply({error:error instanceof Error ? error.message : 'UNKNOWN'});
  }
});
