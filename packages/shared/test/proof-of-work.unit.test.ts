import {createHash, randomBytes} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {
  loginProofMaxNonce, loginProofPrefix, loginProofProgress, meetsLoginProof, solveLoginProof,
} from '../src/modules/mfa/proof-of-work';

const reference = (salt: string, nonce: number) =>
  createHash('sha256').update(`${salt}:${nonce}`).digest().readUInt32BE(0);
const saltOf = (seed: string) => createHash('sha256').update(seed).digest('hex').slice(0, 32);
const randomSalt = () => randomBytes(16).toString('hex');

describe('loginProofPrefix', () => {
  it('matches node:crypto across digit-count boundaries', () => {
    const boundaries = [0, 1, 9, 10, 99, 100, 999, 1000, 65535, 65536, 999999, 1000000, 999999999, 1000000000,
      2147483647, 2147483648, loginProofMaxNonce - 1, loginProofMaxNonce];
    for (let i = 0; i < 8; i++) {
      const salt = randomSalt();
      for (const nonce of boundaries) expect(loginProofPrefix(salt, nonce), `${salt}:${nonce}`).toBe(reference(salt, nonce));
    }
  });

  it('matches node:crypto on random salts and nonces', () => {
    for (let i = 0; i < 500; i++) {
      const salt = randomSalt();
      const nonce = randomBytes(4).readUInt32BE(0) >>> (i % 32);
      expect(loginProofPrefix(salt, nonce), `${salt}:${nonce}`).toBe(reference(salt, nonce));
    }
  });

  it('rejects salts outside 32 lowercase hex characters', () => {
    for (const salt of ['', 'abc', 'A'.repeat(32), 'g'.repeat(32), '0'.repeat(31), '0'.repeat(33), `${'0'.repeat(31)}:`])
      expect(() => loginProofPrefix(salt, 0), salt).toThrow(RangeError);
  });
});

describe('meetsLoginProof', () => {
  it('counts leading zero bits of the first digest word', () => {
    expect(meetsLoginProof(0x0000ffff, 16)).toBe(true);
    expect(meetsLoginProof(0x0000ffff, 17)).toBe(false);
    expect(meetsLoginProof(0x80000000, 1)).toBe(false);
    expect(meetsLoginProof(0, 32)).toBe(true);
  });
});

describe('solveLoginProof', () => {
  it('returns the first nonce whose node:crypto digest meets the difficulty, past several digit carries', () => {
    const difficulty = 16;
    const found = Array.from({length:6}, (_, i) => {
      const salt = saltOf(`login-proof-${i}`);
      const nonce = solveLoginProof(salt, difficulty);
      expect(Math.clz32(reference(salt, nonce)), `${salt}:${nonce}`).toBeGreaterThanOrEqual(difficulty);
      for (let earlier = 0; earlier < nonce; earlier++)
        if (Math.clz32(reference(salt, earlier)) >= difficulty) expect.fail(`${salt}: ${earlier} precedes ${nonce}`);
      return nonce;
    });
    expect(Math.max(...found)).toBeGreaterThan(100000);
  });

  it('agrees with a brute-force search at low difficulty', () => {
    for (let i = 0; i < 40; i++) {
      const salt = randomSalt();
      let expected = 0;
      while (Math.clz32(reference(salt, expected)) < 6) expected++;
      expect(solveLoginProof(salt, 6), salt).toBe(expected);
    }
  });

  it('reports tried counts at the requested step', () => {
    const salt = saltOf('login-proof-0');
    const reported: number[] = [];
    const nonce = solveLoginProof(salt, 16, tried => reported.push(tried), 1000);
    expect(reported).toEqual(Array.from({length:Math.floor(nonce / 1000)}, (_, i) => (i + 1) * 1000));
  });

  it('rejects an invalid salt before searching', () => {
    expect(() => solveLoginProof('XYZ', 1)).toThrow(RangeError);
  });
});

describe('loginProofProgress', () => {
  it('rises monotonically from zero towards one', () => {
    for (const difficulty of [1, 12, 20, 32]) {
      let previous = loginProofProgress(0, difficulty);
      expect(previous).toBe(0);
      for (let tried = 1; tried <= 2 ** (difficulty + 3); tried = Math.ceil(tried * 1.7)) {
        const current = loginProofProgress(tried, difficulty);
        expect(current).toBeGreaterThanOrEqual(previous);
        expect(current).toBeLessThanOrEqual(1);
        previous = current;
      }
      expect(previous).toBeGreaterThan(0.98);
    }
  });
});
