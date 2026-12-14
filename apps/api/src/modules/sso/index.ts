import {Module} from '@nestjs/common';
import {featureModule as MailModule} from '../mail';
import {SecretsModule} from '../secrets';
import {MfaModule} from '../mfa';
import {SsoAdminController} from './admin';
import {DomainDns,DomainRecheck} from './dns';
import {DomainNotices} from './domain-notices';
import {Federation} from './federation';
import {OidcController} from './oidc';
import {SamlController} from './saml';
import {FactorController} from './factor';
import {SsoProfileController} from './profile';
import {SignupController,SignupRetention} from './signup';

@Module({imports:[SecretsModule,MailModule,MfaModule],controllers:[SsoProfileController,SamlController,OidcController,FactorController,SsoAdminController,SignupController],
  providers:[SignupRetention,Federation,DomainDns,DomainRecheck,DomainNotices]})
export class featureModule {}
export {inviteDomain} from './access-policy';
