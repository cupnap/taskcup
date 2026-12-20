import type {Transaction} from '../../core';
import {reportProblems} from './project-reports';
import type {SourceItem} from './project-source';

type Place={binding:string;kind:SourceItem['kind']};
const diskFailures=/^(ENOSPC|EDQUOT|EROFS|EIO|EACCES|EPERM|EMFILE|ENFILE|ENODEV|ENXIO|ESTALE)$/;

// Whether Taskcup can store no file at all now. Anything else is about the one file.
export const storageDown=(error:unknown)=>error instanceof Error && 'code' in error && diskFailures.test(String(error.code));

// From half a minute to about half an hour.
export async function pauseStorage(tx:Transaction,site:string) {
  await tx.client.query(`UPDATE peer_project_passes SET storage_retry_at=clock_timestamp()+interval '30 seconds'*power(2,storage_failures),
    storage_failures=least(storage_failures+1,6) WHERE site_id=$1`,[site]);
}

export async function resumeStorage(tx:Transaction,site:string) {
  await tx.client.query('UPDATE peer_project_passes SET storage_retry_at=NULL,storage_failures=0 WHERE site_id=$1',[site]);
}

// The live queue goes before the changes of the source, so files that Taskcup could not store leave it. A file that was
// tried waits longer every time. Jira has no recovery queue: there the files come back with the storage, or hours later.
export async function deferFiles(tx:Transaction,site:string,{binding,kind}:Place,recoverable:boolean,tried:boolean) {
  if (!recoverable) await tx.client.query(`INSERT INTO peer_project_detail_retries(binding_id,kind,site_id,retry_at)
    SELECT $1,$2,$3,CASE WHEN storage_retry_at>clock_timestamp() THEN storage_retry_at
      ELSE clock_timestamp()+interval '4 hours' END FROM peer_project_passes WHERE site_id=$3
    ON CONFLICT DO NOTHING`,[binding,kind,site]);
  else await tx.client.query(`INSERT INTO peer_project_recovery_pages AS d(binding_id,kind,site_id,unkept,attempts,retry_at)
    SELECT $1,$2,$3,true,$4::int,CASE WHEN $4=0 THEN '-infinity' ELSE clock_timestamp()+interval '30 seconds' END
    ON CONFLICT(binding_id,kind) DO UPDATE SET unkept=true,attempts=least(d.attempts+$4,9),reading_id=excluded.reading_id,cursor=NULL,withdrawing=false,
      reread=false,tried='{}',passed=0,landmark=NULL,
      retry_at=CASE WHEN $4=0 THEN d.retry_at ELSE clock_timestamp()+interval '30 seconds'*(1<<d.attempts) END`,[binding,kind,site,Number(tried)]);
}

const askedDaily=20;
// The issue is there, so it is the kind that the token may not read: one line of the report for the project, and one
// question a day of the issue. A kind that no issue has answered is asked of a few issues a day, those not asked yet first.
export async function refuseDetails(tx:Transaction,site:string,{binding,kind}:Place) {
  await tx.client.query(`INSERT INTO peer_project_recovery_pages AS d(binding_id,kind,site_id,attempts,retry_at,refused)
    VALUES($1,$2,$3,1,clock_timestamp()+interval '1 day',true)
    ON CONFLICT(binding_id,kind) DO UPDATE SET attempts=greatest(d.attempts,1),retry_at=excluded.retry_at,refused=true`,[binding,kind,site]);
  await tx.client.query(`INSERT INTO peer_project_refused_details AS r(site_id,kind) VALUES($1,$2) ON CONFLICT(site_id,kind) DO UPDATE
    SET refusals=(r.refusals+1)%$3,retry_at=CASE WHEN r.refusals+1>=$3 THEN clock_timestamp()+interval '1 day' ELSE r.retry_at END
    WHERE NOT r.answered AND r.retry_at<=clock_timestamp()`,[site,kind,askedDaily]);
  await reportProblems(tx,site,[{id:kind,reason:'details-refused'}]);
}

export async function openDetails(tx:Transaction,site:string,kind:SourceItem['kind']) {
  await tx.client.query(`INSERT INTO peer_project_refused_details AS r(site_id,kind,answered,refusals) VALUES($1,$2,true,0)
    ON CONFLICT(site_id,kind) DO UPDATE SET answered=true,refusals=0,retry_at='-infinity' WHERE NOT r.answered`,[site,kind]);
}

export async function settleRefusal(tx:Transaction,site:string,kind:SourceItem['kind']) {
  await tx.client.query(`DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2 AND reason='details-refused'
    AND NOT EXISTS(SELECT FROM peer_project_recovery_pages WHERE site_id=$1 AND kind=$2 AND refused)`,[site,kind]);
}
