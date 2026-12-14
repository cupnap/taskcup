import {Module} from '@nestjs/common';
import {ProjectsModule} from '../projects';
import {CategoriesController} from './controller';
import {CategoryCatalogue} from './service';
import {CategoryTransferWorker} from './transfer';
import './issue-extension';
import './query';

@Module({imports: [ProjectsModule], controllers: [CategoriesController], providers: [CategoryCatalogue, CategoryTransferWorker]})
export class featureModule {}
