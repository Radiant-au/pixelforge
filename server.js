import { buildApp } from './src/app.js';

const { fastify, config } = await buildApp();

async function shutdown(signal) {
  fastify.log.info({ signal }, 'Shutting down PixelForge');
  await fastify.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

await fastify.listen({ port: config.port, host: config.host });
