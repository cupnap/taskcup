import {hash} from 'node:crypto';
import type {Request, Response} from 'express';
import {addressBudgetKey, clientAddress} from './client-address';
import {demoSessionCookie} from './demo-mode';
import {ApiError} from './errors';
import {RequestAdmission} from './request-admission';

const addressCapacity = 192;
const waitMs = 600;
const credentialBurst = 12;
const writeBurst = 12;

type Budget = {remaining: number; reset: number};

function spend(budget: Budget, capacity: number) {
  const now = performance.now();
  if (budget.reset <= now) {
    budget.remaining = capacity;
    budget.reset = now + 1000;
  }
  if (budget.remaining === 0) return false;
  budget.remaining--;
  return true;
}

export function demoCredential(cookie?: string) {
  const prefix = demoSessionCookie()+'=';
  const credentials = cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  const token = credentials?.length === 1 ? credentials[0]!.slice(prefix.length) : '';
  return /^[a-f0-9]{64}$/.test(token) ? hash('sha256',token) : undefined;
}

export class DemoRequestLimited extends ApiError {
  constructor(readonly reason: 'visit' | 'address' | 'credential' | 'write-rate') {
    super(429,'RATE_LIMITED','Too Many Requests');
  }

  headers(response?: Response) {
    if (!response || response.headersSent) return;
    response.setHeader('Retry-After','1');
    response.setHeader('RateLimit-Reason','taskcup-demo-'+this.reason);
  }
}

export class DemoRequestAdmission {
  private readonly queue: RequestAdmission;
  private readonly addresses = new Map<string, number>();
  private readonly issued = new Map<string, Budget>();
  private readonly credentialBudget: Budget = {remaining:0,reset:0};
  private checkingCredential = false;

  constructor(poolSize: number, private readonly maxIssued: number) {
    // Leave connections for visit creation, cleanup and other background work.
    this.queue = new RequestAdmission(Math.max(1,poolSize-2),{
      ownerSlots:3,secondarySlots:2,secondaryCapacity:2,queueCapacity:768,
      ownerQueueCapacity: owner => owner ? 24 : 64,
    });
  }

  remember(key: string) {
    const writes = this.issued.get(key) ?? {remaining:0,reset:0};
    this.issued.delete(key);
    this.issued.set(key,writes);
    if (this.issued.size > this.maxIssued) this.issued.delete(this.issued.keys().next().value!);
  }

  async authenticate<T>(key: string, lookup: () => Promise<T | null>) {
    // A hit only grants admission. The database still verifies session liveness on every request.
    if (this.issued.has(key)) {
      const actor = await lookup();
      if (actor) this.remember(key);
      else this.issued.delete(key);
      return actor;
    }
    if (this.checkingCredential || !spend(this.credentialBudget,credentialBurst)) throw new DemoRequestLimited('credential');
    this.checkingCredential = true;
    try {
      const actor = await lookup();
      if (actor) this.remember(key);
      return actor;
    } finally {
      this.checkingCredential = false;
    }
  }

  chargeWrite(key: string) {
    const budget = this.issued.get(key);
    if (!budget) return false;
    if (!spend(budget,writeBurst)) throw new DemoRequestLimited('write-rate');
    return true;
  }

  checkQueue(key?: string) {
    const owner = key && this.issued.has(key) ? key : '';
    if (this.queue.full(owner)) throw new DemoRequestLimited('visit');
    return owner;
  }

  async acquire(request: Request, key?: string) {
    const owner = this.checkQueue(key);
    const address = addressBudgetKey(await clientAddress(request),64);
    const pending = this.addresses.get(address) ?? 0;
    if (pending >= addressCapacity) throw new DemoRequestLimited('address');
    this.addresses.set(address,pending+1);
    const releaseAddress = () => {
      const remaining = this.addresses.get(address)!-1;
      if (remaining) this.addresses.set(address,remaining);
      else this.addresses.delete(address);
    };
    const secondary = !owner;
    const response = request.res;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    if (response?.destroyed) cancel();
    response?.once('close',cancel);
    const admitted = await this.queue.acquire(owner,performance.now()+waitMs,abort.signal,secondary);
    response?.off('close',cancel);
    if (!admitted) {
      releaseAddress();
      throw new DemoRequestLimited('visit');
    }
    return () => {
      this.queue.release(owner,secondary);
      releaseAddress();
    };
  }
}
