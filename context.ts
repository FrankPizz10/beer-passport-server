import { PrismaClient } from '@prisma/client';
import { mockDeep, DeepMockProxy } from 'jest-mock-extended';
import dotenv from 'dotenv';
import { logDatabaseEvent } from './src/observability/logger';

dotenv.config();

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
      prisma: new PrismaClient({ log: ['query', 'info', 'warn', 'error'], datasources: { db: { url: process.env.DATABASE_URL } } }),
    };
  }
  else {
    const prisma = new PrismaClient({
      log: [
        { emit: 'event', level: 'error' },
        { emit: 'event', level: 'warn' },
      ],
      datasources: { db: { url: process.env.DATABASE_URL } },
    });
    prisma.$on('error', event => logDatabaseEvent('error', event.target, event.message));
    prisma.$on('warn', event => logDatabaseEvent('warn', event.target, event.message));
    return { prisma };
  }
};
