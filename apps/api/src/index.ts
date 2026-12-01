import { createServer } from './server.js';
import { getLocalConfig } from './config/environment.js';

const app = await createServer();
const config = getLocalConfig();
await app.listen({ host: config.host, port: config.port });
console.log(`ReviewLens: http://${config.host}:${config.port}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
