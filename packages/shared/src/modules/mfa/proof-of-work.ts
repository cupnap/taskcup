const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

export const loginProofSaltPattern = /^[0-9a-f]{32}$/;
export const loginProofMaxNonce = 0xffffffff;

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

function round(state: Int32Array, w: Int32Array, from: number, to: number) {
  let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
  for (let i = from; i < to; i++) {
    const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0] = a; state[1] = b; state[2] = c; state[3] = d; state[4] = e; state[5] = f; state[6] = g; state[7] = h;
}

// Hashes `${salt}:${nonce}` as one SHA-256 block and returns the first digest word.
// The 32-character salt fills the first eight words, so their rounds are computed once.
class ProofBlock {
  private readonly bytes = new Uint8Array(64);
  private readonly w = new Int32Array(64);
  private readonly midstate = new Int32Array(H);
  private readonly state = new Int32Array(8);
  private digits = 1;

  constructor(salt: string) {
    if (!loginProofSaltPattern.test(salt)) throw new RangeError('Invalid proof salt');
    for (let i = 0; i < 32; i++) this.bytes[i] = salt.charCodeAt(i);
    this.bytes[32] = 58;
    this.bytes[33] = 48;
    this.pack(0, 8);
    round(this.midstate, this.w, 0, 8);
  }

  set(nonce: number) {
    const text = String(nonce);
    this.digits = text.length;
    for (let i = 0; i < text.length; i++) this.bytes[33 + i] = text.charCodeAt(i);
  }

  increment() {
    const {bytes} = this;
    let i = 32 + this.digits;
    while (i > 32 && bytes[i] === 57) bytes[i--] = 48;
    if (i > 32) bytes[i]!++;
    else {
      bytes[33] = 49;
      bytes[33 + this.digits++] = 48;
    }
  }

  private pack(from: number, to: number) {
    const {bytes, w} = this;
    for (let i = from; i < to; i++)
      w[i] = (bytes[i * 4]! << 24) | (bytes[i * 4 + 1]! << 16) | (bytes[i * 4 + 2]! << 8) | bytes[i * 4 + 3]!;
  }

  prefix() {
    const {bytes, w, state} = this;
    const length = 33 + this.digits;
    bytes.fill(0, length, 62);
    bytes[length] = 0x80;
    bytes[63] = (length * 8) & 0xff;
    bytes[62] = (length * 8) >>> 8;
    this.pack(8, 16);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!, b = w[i - 2]!;
      w[i] = (w[i - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) | 0;
    }
    state.set(this.midstate);
    round(state, w, 8, 64);
    return (H[0]! + state[0]!) >>> 0;
  }
}

export function loginProofPrefix(salt: string, nonce: number) {
  const block = new ProofBlock(salt);
  block.set(nonce);
  return block.prefix();
}

export function meetsLoginProof(prefix: number, difficulty: number) {
  return Math.clz32(prefix) >= difficulty;
}

export function loginProofProgress(tried: number, difficulty: number) {
  return 1 - Math.exp(-tried / 2 ** difficulty);
}

export function solveLoginProof(salt: string, difficulty: number, report?: (tried: number) => void, every = 1 << 16) {
  const block = new ProofBlock(salt);
  for (let nonce = 0; nonce <= loginProofMaxNonce; nonce++) {
    if (meetsLoginProof(block.prefix(), difficulty)) return nonce;
    if (report && (nonce + 1) % every === 0) report(nonce + 1);
    block.increment();
  }
  throw new RangeError('Proof space exhausted');
}
