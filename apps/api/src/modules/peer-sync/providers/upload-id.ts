import {createHash} from 'node:crypto';

export const uploadIdPrefix='upload-';

// A file known only by the address or the secret that opens it is identified by a digest: identifiers appear in reports and logs.
export const uploadId=(reference:string)=>uploadIdPrefix+createHash('sha256').update(reference).digest('hex').slice(0,40);
