import dotenv from 'dotenv';

export interface EnvironmentVariables {
  PORT: string;
  DATABASE_URL: string;
  FIREBASE_TYPE: string;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_PRIVATE_KEY_ID: string;
  FIREBASE_PRIVATE_KEY: string;
  FIREBASE_CLIENT_EMAIL: string;
  FIREBASE_CLIENT_ID: string;
  FIREBASE_AUTH_URI: string;
  FIREBASE_TOKEN_URI: string;
  FIREBASE_AUTH_PROVIDER_X509_CERT_URL: string;
  FIREBASE_CLIENT_X509_CERT_URL: string;
  FIREBASE_UNIVERSE_DOMAIN: string;
  SENTRY_DSN?: string;
}

const REQUIRED_ENVIRONMENT_KEYS = [
  'DATABASE_URL',
  'FIREBASE_TYPE',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_PRIVATE_KEY_ID',
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_CLIENT_ID',
  'FIREBASE_AUTH_URI',
  'FIREBASE_TOKEN_URI',
  'FIREBASE_AUTH_PROVIDER_X509_CERT_URL',
  'FIREBASE_CLIENT_X509_CERT_URL',
  'FIREBASE_UNIVERSE_DOMAIN',
] as const;

type RequiredEnvironmentKey = (typeof REQUIRED_ENVIRONMENT_KEYS)[number];

/**
 * Validate the host-provided runtime environment without reading or writing
 * secret files. dotenv remains supported for local development; production
 * supplies values to the container process (for example with Docker --env-file).
 */
export const environmentVariablesClient = (
  environment: NodeJS.ProcessEnv = process.env,
): EnvironmentVariables => {
  const missing = REQUIRED_ENVIRONMENT_KEYS.filter(key => {
    const value = environment[key];
    return typeof value !== 'string' || value.trim() === '';
  });

  if (missing.length > 0) {
    const message = `Missing required BeerPassport server environment variables: ${missing.join(
      ', ',
    )}`;
    throw new Error(message);
  }

  const required = (key: RequiredEnvironmentKey): string => environment[key] as string;

  return {
    PORT: environment.PORT || '3000',
    DATABASE_URL: required('DATABASE_URL'),
    FIREBASE_TYPE: required('FIREBASE_TYPE'),
    FIREBASE_PROJECT_ID: required('FIREBASE_PROJECT_ID'),
    FIREBASE_PRIVATE_KEY_ID: required('FIREBASE_PRIVATE_KEY_ID'),
    FIREBASE_PRIVATE_KEY: required('FIREBASE_PRIVATE_KEY'),
    FIREBASE_CLIENT_EMAIL: required('FIREBASE_CLIENT_EMAIL'),
    FIREBASE_CLIENT_ID: required('FIREBASE_CLIENT_ID'),
    FIREBASE_AUTH_URI: required('FIREBASE_AUTH_URI'),
    FIREBASE_TOKEN_URI: required('FIREBASE_TOKEN_URI'),
    FIREBASE_AUTH_PROVIDER_X509_CERT_URL: required('FIREBASE_AUTH_PROVIDER_X509_CERT_URL'),
    FIREBASE_CLIENT_X509_CERT_URL: required('FIREBASE_CLIENT_X509_CERT_URL'),
    FIREBASE_UNIVERSE_DOMAIN: required('FIREBASE_UNIVERSE_DOMAIN'),
    SENTRY_DSN: environment.SENTRY_DSN || undefined,
  };
};

if (require.main === module) {
  dotenv.config();

  try {
    environmentVariablesClient();
    console.log('BeerPassport server runtime environment is configured.');
  } catch (error) {
    // Missing variable names are safe to report; never log environment values.
    const message =
      error instanceof Error ? error.message : 'Invalid BeerPassport server runtime environment';
    console.error(message);
    process.exitCode = 1;
  }
}
