import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { auditContextMiddleware } from './common/audit/audit-context.middleware';
import { AuditContextInterceptor } from './common/audit/audit-context.interceptor';
import { DecimalSerializerInterceptor } from './common/interceptors/decimal-serializer.interceptor';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import compression from 'compression';
import { json, urlencoded } from 'express';
import helmet from 'helmet';

import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Opens the audit context for the request. First middleware on purpose: an
  // AsyncLocalStorage scope only covers what runs inside it, so everything that
  // might write has to be downstream of this. The user is filled in later, by
  // AuditContextInterceptor, once the JWT guard has run.
  app.use(auditContextMiddleware);

  // Increase payload limit for base64 images (logos, header banners)
  app.use(json({ limit: '50mb' }));
  app.use(urlencoded({ extended: true, limit: '50mb' }));

  // Enable CORS
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',')
    : true; // reflect request origin if not specified

  app.enableCors({
    origin: allowedOrigins,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
  });

  // Security (disable CSP so Swagger UI can load CSS/JS styles/scripts)
  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );

  // Compression
  app.use(compression());

  // Global Prefix
  app.setGlobalPrefix('api/v1');

  // Global Validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  // Money and quantities are DECIMAL in the database, so Prisma returns
  // Decimal objects whose toJSON is a string. This keeps every amount in every
  // response a JSON number, as clients have always received.
  // The audit interceptor only names the authenticated user in the context the
  // middleware above opened; the rows themselves are written by the Prisma
  // client extension, so coverage does not depend on this being registered.
  app.useGlobalInterceptors(
    new AuditContextInterceptor(),
    new DecimalSerializerInterceptor(),
  );

  // Swagger
  const config = new DocumentBuilder()
    .setTitle('BillNova API')
    .setDescription('Billing ERP API')
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, config);

  SwaggerModule.setup('docs', app, document);

  await app.listen(process.env.PORT ?? 3000);

  console.log(
    `🚀 BillNova API running at http://localhost:${process.env.PORT ?? 3000}`,
  );

  console.log(
    `📖 Swagger Docs: http://localhost:${process.env.PORT ?? 3000}/docs`,
  );
}

bootstrap();
