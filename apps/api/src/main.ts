import 'reflect-metadata';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ModelBodyExceptionFilter } from './auth/model-body-exception.filter.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    logger: ['log', 'warn', 'error'],
  });
  app.useGlobalFilters(new ModelBodyExceptionFilter(app.get(HttpAdapterHost).httpAdapter));

  const extraOrigin = process.env.CONSOLE_CORS_ORIGIN?.trim();
  app.enableCors({
    origin: extraOrigin
      ? [
          'http://127.0.0.1:3000',
          'http://localhost:3000',
          extraOrigin,
        ]
      : true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  app.enableShutdownHooks();

  const host = process.env.CONSOLE_API_HOST?.trim() || '127.0.0.1';
  const port = Number(process.env.CONSOLE_API_PORT || 4000);
  await app.listen(port, host);
  process.stderr.write(`[susuro:console-api] listening on http://${host}:${port}\n`);
}

void bootstrap();
