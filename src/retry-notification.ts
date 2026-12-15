import 'dotenv/config';
import { loadConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { MAX_ATTEMPTS, retryFailedNotification } from './modules/notifications/outbox.js';

async function main() {
  const [id, attempts] = process.argv.slice(2).map(Number);
  if (process.argv.length !== 4 || !id || !Number.isSafeInteger(id) || id < 1 ||
      !attempts || !Number.isSafeInteger(attempts) || attempts < MAX_ATTEMPTS) {
    console.error('Usage: node dist/retry-notification.js ID FAILED_ATTEMPTS');
    process.exitCode = 2;
    return;
  }
  const database = createDb(loadConfig(process.env));
  try {
    if (await retryFailedNotification(database.db, id, attempts)) {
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
