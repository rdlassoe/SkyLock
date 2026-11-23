import { runMain } from '@skylock/shared';
import { buildChaos } from './app.js';
import { loadChaosConfig } from './config.js';

runMain(async () => {
  const kit = buildChaos(loadChaosConfig());
  await kit.listen();
});
