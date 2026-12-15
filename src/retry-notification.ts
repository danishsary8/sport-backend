import 'dotenv/config';
import { loadConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { retryFailedNotification } from './modules/notifications/outbox.js';

async function main() {
  const [id, attempts] = process.argv.slice(2).map(Number);
  const verified = process.argv[4] === '--verified-unsent';
  if (process.argv.length !== (verified ? 5 : 4) || !id || !Number.isSafeInteger(id) || id < 1 ||
      !attempts || !Number.isSafeInteger(attempts) || attempts < 1) {
    console.error('Usage: node dist/retry-notification.js ID FAILED_ATTEMPTS [--verified-unsent]');
    process.exitCode = 2;
    return;
  }
  const database = createDb(loadConfig(process.env));
  try {
    if (await retryFailedNotification(database.db, id, attempts, verified)) {
      console.log('Queued one delivery attempt for notification', id);
    } else {
      console.error('No matching failed delivery. Refresh the notification log.');
      process.exitCode = 1;
    }
  } finally {
    await database.close();
  }
}

main().catch(() => {
  console.error('Cannot verify the retry. Check configuration, database and notification log before retrying.');
  process.exitCode = 1;
});
