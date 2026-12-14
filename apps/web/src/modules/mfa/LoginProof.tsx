import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {captchaChallengeSchema, captchaRequestSchema, loginProofProgress} from '@taskcup/shared';
import {command, RequestError, send} from '../../client';
import {useText} from '../../i18n';
import type {ProofReply, ProofTask} from './proof.worker';

export type ProofSolution = {challenge: string; nonce: number};
type ProofState = {difficulty: number; tried: number; solved: boolean};

export const proofMilestone = (share: number) => Math.min(75, Math.floor(share * 4) * 25);
export const proofFraction = (tried: number, difficulty: number) =>
  Math.min(0.99, Math.floor(loginProofProgress(tried, difficulty) * 100) / 100);

const proofFailed = () => new RequestError('CAPTCHA_REQUIRED', 400);

export function useLoginProof(endpoint = '/auth/captcha') {
  const [state, setState] = useState<ProofState>();
  const solution = useRef<ProofSolution>(undefined);
  const worker = useRef<Worker>(undefined);
  const abort = useRef<() => void>(undefined);
  const generation = useRef(0);

  const reset = useCallback(() => {
    generation.current++;
    worker.current?.terminate();
    worker.current = undefined;
    abort.current?.();
    abort.current = undefined;
    solution.current = undefined;
    setState(undefined);
  }, []);

  useEffect(() => reset, [reset]);

  const solve = useCallback(async (email?: string) => {
    reset();
    const current = generation.current;
    const request = email === undefined ? command(endpoint,'POST',{}) : send(endpoint,'POST',captchaRequestSchema,{email});
    const issued = await request.catch((error: unknown) => {
      if (current === generation.current) throw error;
    });
    if (current !== generation.current) return false;
    const {challenge, salt, difficulty} = captchaChallengeSchema.parse(issued);
    setState({difficulty, tried:0, solved:false});
    const nonce = await new Promise<number | undefined>((resolve, reject) => {
      let job: Worker;
      try {
        job = new Worker(new URL('./proof.worker.ts', import.meta.url), {type:'module'});
      } catch {
        reject(proofFailed());
        return;
      }
      worker.current = job;
      abort.current = () => resolve(undefined);
      job.onmessage = ({data}: MessageEvent<ProofReply>) => {
        if ('tried' in data) setState({difficulty, tried:data.tried, solved:false});
        else if ('nonce' in data) resolve(data.nonce);
        else reject(proofFailed());
      };
      job.onerror = () => reject(proofFailed());
      job.postMessage({salt, difficulty} satisfies ProofTask);
    }).finally(() => {
      if (current !== generation.current) return;
      worker.current?.terminate();
      worker.current = undefined;
      abort.current = undefined;
    });
    if (nonce === undefined || current !== generation.current) return false;
    solution.current = {challenge, nonce};
    setState({difficulty, tried:0, solved:true});
    return true;
  }, [reset,endpoint]);

  const take = useCallback(() => {
    const taken = solution.current;
    solution.current = undefined;
    return taken;
  }, []);

  return useMemo(() => ({state, solve, take, reset}), [state, solve, take, reset]);
}

export function LoginProofStatus({state, posting = false}: {state?: ProofState; posting?: boolean}) {
  const {t, locale} = useText();
  const id = useId();
  const percent = useMemo(() => Intl.NumberFormat(locale, {style:'percent', maximumFractionDigits:0}), [locale]);
  const share = !state ? 0 : state.solved ? 1 : proofFraction(state.tried, state.difficulty);
  const milestone = proofMilestone(share);
  const announcement = !state ? '' : state.solved ? t(posting ? 'mfa.postingVerified' : 'mfa.captchaDone')
    : milestone ? t('mfa.captchaMilestone', {percent:percent.format(milestone / 100)}) : t(posting ? 'mfa.postingVerification' : 'mfa.captchaStarted');
  return <>
    {state && <section className="security-captcha" aria-labelledby={id+'-title'}>
      <h2 id={id+'-title'} className="security-captcha-title">{t(posting ? 'mfa.postingVerification' : 'mfa.captchaTitle')}</h2>
      <p className="security-captcha-hint">{t(posting ? 'mfa.postingHint' : 'mfa.captchaHint')}</p>
      <div className="security-captcha-meter">
        <span id={id+'-label'}>{t('mfa.captchaProgress')}</span>
        <span aria-hidden="true">{percent.format(share)}</span>
        <progress max={1} value={share} aria-labelledby={id+'-label'} />
      </div>
    </section>}
    <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
  </>;
}
