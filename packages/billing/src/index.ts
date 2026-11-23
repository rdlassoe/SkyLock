import { runMain } from '@skylock/shared';
import { buildBilling } from './app.js';
import { loadBillingConfig } from './config.js';

runMain(async () => {
  const kit = await buildBilling(loadBillingConfig());
  await kit.listen();
});
