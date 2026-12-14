import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller, Get, Module, Post, SetMetadata } from '@nestjs/common';
import { DiscoveryModule, NestFactory } from '@nestjs/core';
import { Public, Require, UnscopedParams, unprotectedRoutes } from '../src/core/routes';

@Controller('reports')
class Reports {
  @Public() @Get() list() {
    return [];
  }
}
@Module({ imports: [DiscoveryModule], controllers: [Reports] })
class Fixture {}

test('every route declares its access policy', async () => {
  const app = await NestFactory.createApplicationContext(Fixture, {
    logger: false,
  });
  try {
    assert.deepEqual(unprotectedRoutes(app), []);
  } finally {
    await app.close();
  }
});

import { buildApplication } from '../src/bootstrap';
test('all registered application routes declare a permission or public access', async () => {
  const app = await buildApplication();
  try {
    assert.deepEqual(unprotectedRoutes(app), []);
  } finally {
    await app.close();
  }
});
@Controller('missing')
class Missing {
  @Get() detail() {
    return {};
  }
}
@Module({ imports: [DiscoveryModule], controllers: [Missing] })
class MissingFixture {}
test('missing declaration identifies controller and handler', async () => {
  const app = await NestFactory.createApplicationContext(MissingFixture, {
    logger: false,
  });
  try {
    assert.deepEqual(unprotectedRoutes(app), ['Missing.detail']);
  } finally {
    await app.close();
  }
});

@Controller('projects/:projectId/reports')
class UnguardedReport {
  @Require('account.self') @UnscopedParams('projectId') @Get() detail() {
    return {};
  }
}
@Module({ imports: [DiscoveryModule], controllers: [UnguardedReport] })
class ProjectResourceFixture {}
test('route audit rejects signed-in access to a project resource parameter', async () => {
  const app = await NestFactory.createApplicationContext(
    ProjectResourceFixture,
    { logger: false },
  );
  try {
    assert.deepEqual(unprotectedRoutes(app), ['UnguardedReport.detail']);
  } finally {
    await app.close();
  }
});

@Controller('work/:unregisteredKey')
class UnknownResource {
  @Get() @Require('account.self') detail() {
    return {};
  }
}
@Module({ imports: [DiscoveryModule], controllers: [UnknownResource] })
class UnknownResourceFixture {}
test('route audit detects a resource without a registered resolver', async () => {
  const app = await NestFactory.createApplicationContext(
    UnknownResourceFixture,
    { logger: false },
  );
  try {
    assert.deepEqual(unprotectedRoutes(app), ['UnknownResource.detail']);
  } finally {
    await app.close();
  }
});

@Controller('callbacks')
class AdHocSigned {
  @Post() @SetMetadata('taskcup:access', { public: true, signedWebhook: true }) accept() {
    return {};
  }
}
@Module({ imports: [DiscoveryModule], controllers: [AdHocSigned] })
class AdHocSignedFixture {}
test('route audit rejects public policies other than plain and signed', async () => {
  const app = await NestFactory.createApplicationContext(AdHocSignedFixture, { logger: false });
  try {
    assert.deepEqual(unprotectedRoutes(app), ['AdHocSigned.accept']);
  } finally {
    await app.close();
  }
});
