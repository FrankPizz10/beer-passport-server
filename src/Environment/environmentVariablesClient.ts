import dotenv from 'dotenv';
import fs from 'fs';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const SECRET_NAME = process.env.SECRET_NAME || 'prod/beerpassport/server';
const client = new SecretsManagerClient({ region: 'us-east-1' });

interface EnvironmentVariables {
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

const REQUIRED_SECRET_KEYS = [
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

export const environmentVariablesClient = async (): Promise<EnvironmentVariables> => {
  let response;
  try {
    response = await client.send(
      new GetSecretValueCommand({
        SecretId: SECRET_NAME,
        VersionStage: 'AWSCURRENT',
      }),
    );
  } catch {
    // Keep AWS SDK errors out of logs; they can include request details.
    throw new Error('Unable to load BeerPassport server runtime secret from AWS Secrets Manager');
  }

  if (!response.SecretString) {
    throw new Error('BeerPassport server runtime secret has no secret string');
  }

  let secretJSON: Record<string, unknown>;
  try {
    secretJSON = JSON.parse(response.SecretString) as Record<string, unknown>;
  } catch {
    throw new Error('BeerPassport server runtime secret is not valid JSON');
  }

  const missing = REQUIRED_SECRET_KEYS.filter(
    key => typeof secretJSON[key] !== 'string' || secretJSON[key] === '',
  );
  if (missing.length > 0) {
    throw new Error(
      `BeerPassport server runtime secret is missing required keys: ${missing.join(', ')}`,
    );
  }

  const environmentVariables: EnvironmentVariables = {
    PORT: process.env.PORT || '3000',
    DATABASE_URL: secretJSON.DATABASE_URL as string,
    FIREBASE_TYPE: secretJSON.FIREBASE_TYPE as string,
    FIREBASE_PROJECT_ID: secretJSON.FIREBASE_PROJECT_ID as string,
    FIREBASE_PRIVATE_KEY_ID: secretJSON.FIREBASE_PRIVATE_KEY_ID as string,
    FIREBASE_PRIVATE_KEY: secretJSON.FIREBASE_PRIVATE_KEY as string,
    FIREBASE_CLIENT_EMAIL: secretJSON.FIREBASE_CLIENT_EMAIL as string,
    FIREBASE_CLIENT_ID: secretJSON.FIREBASE_CLIENT_ID as string,
    FIREBASE_AUTH_URI: secretJSON.FIREBASE_AUTH_URI as string,
    FIREBASE_TOKEN_URI: secretJSON.FIREBASE_TOKEN_URI as string,
    FIREBASE_AUTH_PROVIDER_X509_CERT_URL: secretJSON.FIREBASE_AUTH_PROVIDER_X509_CERT_URL as string,
    FIREBASE_CLIENT_X509_CERT_URL: secretJSON.FIREBASE_CLIENT_X509_CERT_URL as string,
    FIREBASE_UNIVERSE_DOMAIN: secretJSON.FIREBASE_UNIVERSE_DOMAIN as string,
    SENTRY_DSN: typeof secretJSON.SENTRY_DSN === 'string' ? secretJSON.SENTRY_DSN : undefined,
  };

  return environmentVariables;
};

const setEnvironmentVariables = async () => {
  const envData = await environmentVariablesClient();
  const envString = Object.entries(envData)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  try {
    fs.writeFileSync('.env', envString, { encoding: 'utf8', mode: 0o600 });
    console.log('BeerPassport server runtime environment has been loaded.');
  } catch {
    throw new Error('Unable to write BeerPassport server runtime environment');
  }
};

dotenv.config();
void setEnvironmentVariables();
