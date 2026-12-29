import { NestFactory } from '@nestjs/core';
import { join } from 'path';
import { static as serveStatic } from 'express';
import { parseCorsOrigins } from '@/common/utils/web-origin';
import { existsSync } from 'node:fs';
import {
  LocalCourseSchemaError,
  startupReadiness,
} from './psychologists/course-schema-version';
import { useLegacyCourseSchema } from './psychologists/course-runtime';
import { MigrationError } from './psychologists/course-migration-snapshot';

async function bootstrap() {
  if (existsSync('config/.env')) process.loadEnvFile('config/.env');
  try {
    useLegacyCourseSchema((await startupReadiness(true)) === 'legacy');
  } catch (error) {
    console.error(
      error instanceof MigrationError
        ? error.message
        : 'COURSE_SCHEMA_UNAVAILABLE',
    );
    if (error instanceof LocalCourseSchemaError)
      console.error(
        'Local domData recovery: docs/specs/local-development.md#local-domdata-recovery',
      );
    process.exitCode = 1;
    return;
  }
  const { AppModule } = await import('./app.module');
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  app.getHttpAdapter().getInstance().set('trust proxy', 1);
  const uploadsRoot = join(process.cwd(), 'uploads');

  // Enable CORS for configured origins.
  app.enableCors({
    origin: parseCorsOrigins(process.env.CORS_ORIGINS, process.env.NODE_ENV),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  });

  // Media-managed uploads are served through the Media controller so
  // publication status cannot be bypassed with raw filesystem URLs.
  app.use(/^\/uploads\/media(?:\/|$)/, (_req, res) => {
    res.status(404).end();
  });
  app.use(/^\/uploads\/thumbnails(?:\/|$)/, (_req, res) => {
    res.status(404).end();
  });
  app.use('/uploads', serveStatic(uploadsRoot));

  await app.listen(process.env.PORT ?? 3003);
  if (process.send) {
    process.send('ready');
  }
}
bootstrap();
