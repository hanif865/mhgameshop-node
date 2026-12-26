import { Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env';
import { logger } from '../utils/logger';
import { QUEUE_NAME } from './index';
import { loadOrder, runAutoTopup } from '../services/order.service';
import { ensureHoldReasonColumn, holdOrder } from '../services/order-hold.service';
import {
  ensureLikeSubscriptionsTable,
  runDueLikeSubscriptions,
} from '../services/like-subscription.service';

/**
 * Auto-topup worker. Run as a separate process:  npm run worker  (dev)
 *
 * - Processes one job at a time with a rate limit (1 job / second) to avoid
 *   hammering the provider.
 * - Retries up to 3 times (configured on the job); on final failure the order
 *   goes on hold for the admin to look at.
 */
const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });

const worker = new Worker(
  QUEUE_NAME,
  async (job: Job<{ orderId: number }>) => {
    const { orderId } = job.data;
    const order = await loadOrder(orderId);
    if (!order) {
      logger.warn(`Worker: order ${orderId} not found`);
      return;
    }
    await runAutoTopup(order);
  },
  {
    connection,
    concurrency: 1,
    limiter: { max: 1, duration: 1000 }, // 1 job/sec
  },
);

worker.on('completed', (job) => {
  logger.info(`✓ Auto-topup job ${job.id} completed (order ${job.data.orderId})`);
});

worker.on('failed', async (job, err) => {
  if (!job) return;
  logger.error(`✗ Auto-topup job ${job.id} failed: ${err.message}`);
  // Final attempt exhausted → hold.
  if (job.attemptsMade >= (job.opts.attempts ?? 1)) {
    logger.warn(`Auto-topup exhausted retries for order ${job.data.orderId} — on hold`);
    await holdOrder(job.data.orderId, err.message).catch((e) =>
      logger.error(`Hold failed: ${e.message}`),
    );
  }
});

// API-র আগে worker চালু হলেও hold-এর কারণ লেখা যাবে
ensureHoldReasonColumn().catch((e) => logger.error('hold reason column ensure failed: ' + e.message));

logger.info('🛠  Auto-topup worker started');

// ---------------------------------------------------------------------------
// Auto-like subscription scheduler (মাসিক/সাপ্তাহিক প্যাকেজ)।
// প্রতি ১০ মিনিটে due (next_run_at <= now) সাবস্ক্রিপশনের আজকের লাইক পাঠায়।
// ফিক্সড ডেলিভারি-টাইম হওয়ায় ঠিক মিনিটে না চললেও সমস্যা নেই — টিক পরে ধরে ফেলে।
// ---------------------------------------------------------------------------
const LIKE_SUB_TICK_MS = 10 * 60 * 1000;

async function likeSubTick() {
  try {
    await runDueLikeSubscriptions();
  } catch (e) {
    logger.error(`LikeSub scheduler tick failed: ${(e as Error).message}`);
  }
}

let likeSubTimer: NodeJS.Timeout | undefined;
ensureLikeSubscriptionsTable()
  .then(() => {
    // বুটের একটু পরে প্রথম টিক (down-time এ miss হওয়া ডেলিভারি ধরতে), তারপর প্রতি ১০ মিনিটে।
    setTimeout(likeSubTick, 15_000);
    likeSubTimer = setInterval(likeSubTick, LIKE_SUB_TICK_MS);
    logger.info('🗓️  Like-subscription scheduler started (every 10m)');
  })
  .catch((e) => logger.error('like_subscriptions ensure failed: ' + e.message));

process.on('SIGTERM', async () => {
  if (likeSubTimer) clearInterval(likeSubTimer);
  await worker.close();
  process.exit(0);
});
