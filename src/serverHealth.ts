import { getPrisma } from './Discovery/db';

export interface HealthStatus {
  statusCode: number;
  body: { ok: boolean; db: 'ok' | 'unavailable' };
}

export const getHealthStatus = async (
  checkDatabase: () => Promise<unknown> = async () => getPrisma().$queryRaw`SELECT 1`,
): Promise<HealthStatus> => {
  try {
    await checkDatabase();
    return { statusCode: 200, body: { ok: true, db: 'ok' } };
  } catch {
    return { statusCode: 503, body: { ok: false, db: 'unavailable' } };
  }
};
