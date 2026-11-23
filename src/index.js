import { createApp } from './server.js';

const host = process.env.HOST || '127.0.0.1';
const portText = process.env.PORT ?? '3000';
if (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

const app = createApp();
app.on('error', (error) => {
  console.error('Manager server failed:', error.message);
  process.exitCode = 1;
});
process.once('SIGTERM', () => {
  app.close((error) => {
    if (error) {
      console.error('Manager shutdown failed:', error.message);
      process.exitCode = 1;
    }
  });
});
app.listen(Number(portText), host, () => {
  console.log(`Factorio manager listening on ${host}:${portText}`);
});
