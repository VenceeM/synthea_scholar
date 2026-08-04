import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';

function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const isProduction = process.env.NODE_ENV === 'production';

  app.use(
    helmet({
      // Swagger UI's assets rely on inline styles/scripts; only relax CSP where the
      // docs endpoint is actually mounted (non-production), never in production.
      contentSecurityPolicy: isProduction ? undefined : false,
    }),
  );
  app.use(cookieParser());

  app.enableCors({
    origin: parseCorsOrigins(process.env.CORS_ORIGINS),
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Docs describe every route including auth-protected ones -- keep them off production
  // deployments rather than gating with auth, same spirit as not exposing anything
  // unnecessary publicly by default.
  if (!isProduction) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Synthea Scholar API')
      .setDescription(
        'AI knowledge synthesis engine: document ingestion, claim extraction, concept graph, contradiction detection, and cited synthesis.',
      )
      .setVersion(process.env.npm_package_version ?? '0.0.1')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'jwt',
      )
      .addApiKey({ type: 'apiKey', name: 'x-api-key', in: 'header' }, 'api-key')
      .build();
    const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, swaggerDocument);
  }

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
