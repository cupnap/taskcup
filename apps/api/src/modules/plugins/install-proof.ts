import { Controller, HttpCode, Inject, Post } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pluginInstallProofSchema } from '@taskcup/shared';
import { ApiError, Database, parse, SignedPublic } from '../../core';
import { ApiBody } from '../../core/api-schema';
import { clusterSigningKey } from '../../core/pagination';

async function installMac(db:Database,stamp:string,digest:string) {
  return createHmac('sha256',await clusterSigningKey(db))
    .update(JSON.stringify(['taskcup.plugin-install.v1',stamp,digest])).digest();
}

export async function issueInstallProof(db:Database,stamp:number,body:string) {
  const digest=createHash('sha256').update(body).digest('hex');
  const mac=await installMac(db,String(stamp),digest);
  return stamp+'.'+mac.toString('hex');
}

@Controller('plugins')
export class InstallVerifier {
  constructor(@Inject(Database) private readonly db:Database) {}

  // A service pins Taskcup's address in its configuration. First contact can then be authenticated
  // before the newly introduced installation secret becomes a trusted signing key.
  @Post('verify-install') @SignedPublic() @HttpCode(204)
  async verify(@ApiBody(pluginInstallProofSchema) body:unknown) {
    const {digest,proof}=parse(pluginInstallProofSchema,body);
    const [stamp,mac]=proof.split('.') as [string,string];
    if (Math.abs(Math.floor(Date.now()/1000)-Number(stamp))>300 ||
        !timingSafeEqual(Buffer.from(mac,'hex'),await installMac(this.db,stamp,digest)))
      throw new ApiError(401,'PLUGIN_INSTALL_PROOF','Invalid installation proof');
  }
}
