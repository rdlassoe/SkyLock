import { runMain } from '@skylock/shared';
import { buildSeatLock } from './app.js';
import { loadSeatLockConfig } from './config.js';

runMain(async () => {
  const kit = await buildSeatLock(loadSeatLockConfig());
  await kit.listen();
});
