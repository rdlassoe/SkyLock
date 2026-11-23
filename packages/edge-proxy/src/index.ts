import { runMain } from '@skylock/shared';
import { buildEdge } from './app.js';
import { loadEdgeConfig } from './config.js';

runMain(async () => {
  const kit = buildEdge(loadEdgeConfig());
  await kit.listen();
});
