import {Module} from '@nestjs/common';
import {ProjectsModule} from '../projects';
import {featureModule as BoardsModule} from '../boards';
import {featureModule as QueryModule} from '../query';
import {featureModule as IssuesModule,registerIssueExtension} from '../issues';
import {FormTemplates} from './store';
import {FormTemplatesController} from './templates-controller';
import {FormSubmissions} from './submissions';
import {IssueForms} from './issue-forms';
import {IssueFormsController} from './issue-controller';
import {FormsAutomation} from './automation';
import './query';
import {PublicFormCollectorController,PublicFormSharesController} from './public-controller';
import {PublicForms} from './public-intake';
import {IssueFormExportsController} from './issue-form-exports';
import {BulkFormExportsController} from './bulk-export-controller';
import {BulkFormExports} from './bulk-export-service';
import {BulkFormExportDownload} from './bulk-export-download';
import {BulkFormExportWorker} from './bulk-export-worker';
import {FormReferences} from './references';
import {CollectorFormUploadsController,FormUploadInterceptor,IssueFormUploadsController,ShareFormUploadsController} from './form-upload-controller';

registerIssueExtension({key:'forms',readAction:'forms.read',history:{labelKey:'forms.title'}});

@Module({
  imports:[ProjectsModule,IssuesModule,BoardsModule,QueryModule],
  controllers:[FormTemplatesController,IssueFormsController,PublicFormCollectorController,PublicFormSharesController,BulkFormExportsController,
    IssueFormExportsController,CollectorFormUploadsController,ShareFormUploadsController,IssueFormUploadsController],
  providers:[FormTemplates,FormSubmissions,IssueForms,FormsAutomation,PublicForms,FormUploadInterceptor,FormReferences,
    BulkFormExports,BulkFormExportDownload,BulkFormExportWorker],
})
export class featureModule {}
