import { createPrismaClient } from '../../context';
import dotenv from 'dotenv';

dotenv.config();

const RETRIES = 15;
const RETRY_DELAY_MS = 10000;

const wait = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

export const waitForPostgres = async (prisma = createPrismaClient()): Promise<void> => {
  try {
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        console.log('PostgreSQL is reachable.');
        return;
      } catch {
        console.error(`PostgreSQL readiness check ${attempt}/${RETRIES} failed.`);
        if (attempt === RETRIES) {
          throw new Error('PostgreSQL did not become ready');
        }
        await wait(RETRY_DELAY_MS);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
};

void waitForPostgres().catch(() => {
  console.error('PostgreSQL readiness check failed; server startup aborted.');
  process.exitCode = 1;
});
