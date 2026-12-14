import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import { ApiFilter, Database, EventBus } from '../../src/core';
import { ClusterMembership } from '../../src/core/cluster';
import { HealthController } from '../../src/core/health';

@Module({
  controllers: [HealthController],
  providers: [Database, EventBus, ClusterMembership, { provide: APP_FILTER, useClass: ApiFilter }],
})
class OutboxTestModule {}

export async function createOutboxApp() {
  const app = await NestFactory.create(OutboxTestModule, {
    logger: ['error', 'warn'],
  });
  app.setGlobalPrefix('api');
  return app;
}
