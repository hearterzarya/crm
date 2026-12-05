import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { Prisma } from '../generated/prisma/client.js';
import type { Deps, App } from './context.js';
import { authenticate } from './session.js';
import { AppError } from '../lib/errors.js';
import { loggerOptions } from '../lib/logger.js';
import { registerRoutes, registerPublicRoutes } from '../modules/index.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function buildApp(deps: Deps): Promise<App> {
  const { config } = deps;
  const app = Fastify({
    logger: loggerOptions,
    genReqId: (req) => (typeof req.headers['x-request-id'] === 'string' && /^[\w-]{8,64}$/.test(req.headers['x-request-id']) ? req.headers['x-request-id'] : randomUUID()),
    trustProxy: config.APP_ENV === 'production' || config.APP_ENV === 'staging',
    bodyLimit: 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.decorate('deps', deps);
  app.decorateRequest('auth', null);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        objectSrc: ["'none'"],
      },
    },
    hsts: config.APP_ENV === 'production' ? { maxAge: 31536000, includeSubDomains: true } : false,
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  await app.register(multipart, { limits: { fileSize: config.UPLOAD_MAX_BYTES, files: 1, fields: 10 } });

  await app.register(swagger, {
    openapi: {
      info: { title: 'everThere CRM internal API', version: '1.0.0', description: 'Internal application API. Not a GoHighLevel API.' },
      components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'et_session' } } },
      security: [{ session: [] }],
    },
    transform: jsonSchemaTransform,
  });
  if (config.APP_ENV !== 'production') await app.register(swaggerUi, { routePrefix: '/api/docs' });

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });

  // CSRF: session cookies are SameSite=Lax; additionally every state-changing request must come from our own origin.
  app.addHook('onRequest', async (req) => {
    if (!MUTATING.has(req.method) || !req.url.startsWith('/api/v1/') || req.url.startsWith('/api/v1/webhooks/')) return;
    const origin = req.headers.origin;
    const fetchSite = req.headers['sec-fetch-site'];
    const sameOrigin = origin ? origin === config.APP_ORIGIN : fetchSite === undefined || fetchSite === 'same-origin';
    if (!sameOrigin) throw new AppError('forbidden', 'Cross-origin request rejected');
  });

  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details }, requestId: req.id });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const fields = err.validation.map((v) => ({ path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'), message: v.message }));
      return reply.status(422).send({ error: { code: 'validation_failed', message: 'Some fields need attention', details: { fields } }, requestId: req.id });
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2002') return reply.status(409).send({ error: { code: 'conflict', message: 'A record with these details already exists' }, requestId: req.id });
      if (err.code === 'P2025') return reply.status(404).send({ error: { code: 'not_found', message: 'Record not found' }, requestId: req.id });
    }
    const pgCode = (err as { cause?: { code?: string }; meta?: { code?: string } }).meta?.code ?? (err as { cause?: { code?: string } }).cause?.code;
    if (pgCode === '23P01' || /appointments_no_agent_overlap/.test(err.message)) {
      return reply.status(409).send({ error: { code: 'conflict', message: 'This agent already has an appointment at that time' }, requestId: req.id });
    }
    const status = (err as FastifyError).statusCode;
    if (status && status < 500) {
      const code = status === 429 ? 'rate_limited' : status === 413 ? 'bad_request' : 'bad_request';
      return reply.status(status).send({ error: { code, message: status === 429 ? 'Too many requests. Slow down and try again shortly.' : err.message }, requestId: req.id });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal', message: 'Something went wrong. The error has been logged.' }, requestId: req.id });
  });

  await app.register(
    async (api) => {
      await registerPublicRoutes(api as App);
      await api.register(async (protectedApi) => {
        protectedApi.addHook('onRequest', authenticate(deps));
        await registerRoutes(protectedApi as App);
      });
    },
    { prefix: '/api/v1' },
  );

  // In production the API also serves the built web app (single origin: no CORS, cookies stay first-party).
  const webDist = fileURLToPath(new URL('../../../web/dist', import.meta.url));
  const bundledWeb = fileURLToPath(new URL('./web', import.meta.url));
  const staticRoot = existsSync(bundledWeb) ? bundledWeb : existsSync(webDist) ? webDist : null;
  if (staticRoot && config.APP_ENV !== 'test') {
    await app.register(fastifyStatic, { root: staticRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/') ? reply.status(404).send({ error: { code: 'not_found', message: 'Route not found' } }) : reply.sendFile('index.html'),
    );
  }

  return app as unknown as App;
}
