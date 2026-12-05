import { environmentVariablesClient } from '../../src/Environment/environmentVariablesClient';

const requiredEnvironment = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: 'postgresql://server-user:private-value@postgres:5432/beerpassport',
  FIREBASE_TYPE: 'service_account',
  FIREBASE_PROJECT_ID: 'beerpassport-production',
  FIREBASE_PRIVATE_KEY_ID: 'private-key-id',
  FIREBASE_PRIVATE_KEY: 'private-key-value',
  FIREBASE_CLIENT_EMAIL: 'server@example.invalid',
  FIREBASE_CLIENT_ID: 'client-id',
  FIREBASE_AUTH_URI: 'https://accounts.example.invalid/o/oauth2/auth',
  FIREBASE_TOKEN_URI: 'https://oauth2.example.invalid/token',
  FIREBASE_AUTH_PROVIDER_X509_CERT_URL: 'https://www.example.invalid/certificates',
  FIREBASE_CLIENT_X509_CERT_URL: 'https://www.example.invalid/client-certificates',
  FIREBASE_UNIVERSE_DOMAIN: 'example.invalid',
});

describe('environmentVariablesClient', () => {
  it('validates host-provided runtime values and defaults the port', () => {
    const environment = requiredEnvironment();

    expect(environmentVariablesClient(environment)).toEqual({
      ...environment,
      PORT: '3000',
      SENTRY_DSN: undefined,
    });
  });

  it('preserves an explicitly configured port and optional Sentry DSN', () => {
    const environment: NodeJS.ProcessEnv = {
      ...requiredEnvironment(),
      PORT: '3100',
      SENTRY_DSN: 'https://sentry.example.invalid/123',
    };

    expect(environmentVariablesClient(environment)).toMatchObject({
      PORT: '3100',
      SENTRY_DSN: 'https://sentry.example.invalid/123',
    });
  });

  it('fails closed with missing variable names and never includes configured values', () => {
    const environment: NodeJS.ProcessEnv = {
      ...requiredEnvironment(),
      DATABASE_URL: 'postgresql://do-not-log@db/private',
      FIREBASE_PRIVATE_KEY: 'do-not-log-this-private-key',
    };
    delete environment.FIREBASE_PROJECT_ID;
    delete environment.FIREBASE_PRIVATE_KEY_ID;

    try {
      environmentVariablesClient(environment);
      throw new Error('expected the runtime validation to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('FIREBASE_PROJECT_ID');
      expect((error as Error).message).toContain('FIREBASE_PRIVATE_KEY_ID');
      expect((error as Error).message).not.toContain('do-not-log');
    }
  });

  it('does not mutate its input environment', () => {
    const environment = requiredEnvironment();
    const original = { ...environment };

    environmentVariablesClient(environment);

    expect(environment).toEqual(original);
  });
});
