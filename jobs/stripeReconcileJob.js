import logger from '../utils/logger.js';
import { reconcileStripeBilling } from '../services/billing/stripeReconcileService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;

async function run() {
  try {
    const summary = await reconcileStripeBilling();
    logger.info('Stripe daily check finished', summary);
  } catch (error) {
    logger.warn('Stripe daily check failed', { message: error?.message });
  }
}

export function scheduleStripeReconcileJob() {
  setTimeout(() => {
    void run();
    setInterval(() => { void run(); }, DAY_MS);
  }, FIRST_RUN_DELAY_MS);
}
