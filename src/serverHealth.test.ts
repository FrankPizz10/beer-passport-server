import { getHealthStatus } from './serverHealth';

describe('getHealthStatus', () => {
  it('reports healthy only after a database query succeeds', async () => {
    const checkDatabase = jest.fn().mockResolvedValue(undefined);

    await expect(getHealthStatus(checkDatabase)).resolves.toEqual({
      statusCode: 200,
      body: { ok: true, db: 'ok' },
    });
    expect(checkDatabase).toHaveBeenCalledTimes(1);
  });

  it('returns a safe unavailable response when the database check fails', async () => {
    const checkDatabase = jest.fn().mockRejectedValue(new Error('private connection detail'));

    await expect(getHealthStatus(checkDatabase)).resolves.toEqual({
      statusCode: 503,
      body: { ok: false, db: 'unavailable' },
    });
  });
});
