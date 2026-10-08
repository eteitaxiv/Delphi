import Fastify from 'fastify';
import { loadConfig } from './lib/config.js';
import { Db } from './lib/db.js';
import { ExaClient } from './lib/exa.js';
import { registerRoutes } from './lib/routes.js';

const { config, warnings } = loadConfig({ dotenv: '.env' });
const app = Fastify({
  logger: {
    level: config.logLevel,
    redact: { paths: ['req.headers["x-api-key"]', 'req.headers.authorization'], censor: '[redacted]' }
  },
  bodyLimit: 8192,
  trustProxy: true
});

const db = new Db(config.databasePath);
const exa = new ExaClient(config);

for (const warning of warnings) app.log.warn(warning);

app.addHook('onRequest', async (request, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Frame-Options', 'DENY');
  if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
});

const version = '1.1.0';
await registerRoutes(app, { db, config, exa, logger: app.log, version });

app.addHook('onClose', async () => db.close());

const shutdown = async (signal) => {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (error) {
  app.log.error({ err: error }, 'Failed to start Delphi');
  process.exit(1);
}
