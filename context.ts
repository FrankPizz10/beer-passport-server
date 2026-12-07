import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { mockDeep, DeepMockProxy } from 'jest-mock-extended';
import dotenv from 'dotenv';
import { logDatabaseEvent } from './src/observability/logger';

dotenv.config();

export const createPrismaClient = (options: Prisma.PrismaClientOptions = {}): PrismaClient =>
  new PrismaClient({
    ...options,
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  } as Prisma.PrismaClientOptions);

export type Context = {
  prisma: PrismaClient;
};

export type MockContext = {
  prisma: DeepMockProxy<PrismaClient>;
};

export const createMockContext = (): MockContext => {
  return {
    prisma: mockDeep<PrismaClient>(),
  };
};

export const createContext = (): Context => {
  if (process.env.ENVIRONMENT === 'DEV') {
    return {
      prisma: createPrismaClient({ log: ['query', 'info', 'warn', 'error'] }),
    };
  } else {
    type EventLogClient = PrismaClient<{
      log: [{ emit: 'event'; level: 'error' }, { emit: 'event'; level: 'warn' }];
    }>;
    const prisma = createPrismaClient({
      log: [
        { emit: 'event', level: 'error' },
        { emit: 'event', level: 'warn' },
      ],
    }) as unknown as EventLogClient;
    prisma.$on('error', event => logDatabaseEvent('error', event.target, event.message));
    prisma.$on('warn', event => logDatabaseEvent('warn', event.target, event.message));
    return { prisma };
  }
};
