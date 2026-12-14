import {createHmac} from 'node:crypto';

export function integrationSignature(body:string,stamp:number,secrets:readonly (string|Buffer)[]) {
  const signatures=secrets.map(secret=>'v1='+createHmac('sha256',secret).update(stamp+'.'+body).digest('hex'));
  return ['t='+stamp,...signatures].join(',');
}
