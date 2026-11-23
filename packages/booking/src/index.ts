import { runMain } from '@skylock/shared';
import { buildBooking } from './app.js';
import { loadBookingConfig } from './config.js';

runMain(async () => {
  const kit = await buildBooking(loadBookingConfig());
  await kit.listen();
});
