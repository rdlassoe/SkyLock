import { runMain } from '@skylock/shared';
import { buildPricing } from './app.js';
import { loadPricingConfig } from './config.js';

runMain(async () => {
  const kit = await buildPricing(loadPricingConfig());
  await kit.listen();
});
