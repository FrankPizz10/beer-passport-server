import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

type Environment = Record<string, string | undefined>;
type StorageConfig =
  | {
      mode: 'local';
      bucket: string;
      region: string;
      endpoint: string;
      signingEndpoint: string;
      accessKey: string;
      secretKey: string;
    }
  | { mode: 'aws'; bucket: string; region: string };

const required = (env: Environment, name: string): string => {
  const value = env[name];
  if (!value || value.trim() !== value) throw new Error(`Missing or invalid ${name}`);
  return value;
};

// Local mode never uses the SDK endpoint or credential discovery chains.
const localEndpoint = (value: string, signing: boolean): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid local storage endpoint');
  }
  const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname);
  const service = !signing && url.hostname === 'artwork-storage' && url.port === '9000';
  if (
    url.protocol !== 'http:' ||
    (!loopback && !service) ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Local storage endpoint must be an explicit loopback or artwork service address',
    );
  }
  return url.origin;
};

export const artworkStorageConfig = (env: Environment): StorageConfig => {
  const mode = required(env, 'ARTWORK_STORAGE_MODE');
  const bucket = required(env, 'ARTWORK_STORAGE_BUCKET');
  const region = required(env, 'ARTWORK_STORAGE_REGION');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]+$/.test(region))
    throw new Error('Invalid artwork bucket or region');
  if (mode === 'local') {
    if (!/^beerpassport-artwork-local(?:-[a-z0-9-]+)?$/.test(bucket)) {
      throw new Error('Local artwork bucket must use the local namespace');
    }
    const accessKey = required(env, 'ARTWORK_STORAGE_ACCESS_KEY');
    const secretKey = required(env, 'ARTWORK_STORAGE_SECRET_KEY');
    if (accessKey.length < 8 || secretKey.length < 16)
      throw new Error('Invalid local storage credentials');
    return {
      mode,
      bucket,
      region,
      accessKey,
      secretKey,
      endpoint: localEndpoint(required(env, 'ARTWORK_STORAGE_ENDPOINT'), false),
      signingEndpoint: localEndpoint(required(env, 'ARTWORK_STORAGE_SIGNING_ENDPOINT'), true),
    };
  }
  if (mode === 'aws') {
    if (
      env.ARTWORK_STORAGE_ENDPOINT ||
      env.ARTWORK_STORAGE_SIGNING_ENDPOINT ||
      env.ARTWORK_STORAGE_ACCESS_KEY ||
      env.ARTWORK_STORAGE_SECRET_KEY
    ) {
      throw new Error('Local artwork settings are forbidden in AWS mode');
    }
    return { mode, bucket, region };
  }
  throw new Error('Invalid artwork storage mode');
};

const shaPattern = /^[a-f0-9]{64}$/;
const tokenPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const id = (n: number): string => {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid artwork id');
  return String(n);
};
const token = (s: string): string => {
  if (!tokenPattern.test(s)) throw new Error('Invalid artwork key segment');
  return s;
};
const hash = (s: string): string => {
  if (!shaPattern.test(s)) throw new Error('Invalid artwork SHA-256');
  return s;
};
export const artworkMasterKey = (
  assetId: number,
  versionId: number,
  variant: string,
  sha256: string,
): string =>
  `artwork/assets/${id(assetId)}/versions/${id(versionId)}/masters/${token(variant)}/${hash(
    sha256,
  )}`;
export const artworkDerivativeKey = (
  assetId: number,
  versionId: number,
  variant: string,
  slot: string,
  width: number,
  sha256: string,
): string =>
  `artwork/assets/${id(assetId)}/versions/${id(versionId)}/derivatives/${token(variant)}/${token(
    slot,
  )}/${id(width)}/${hash(sha256)}`;

type ObjectKind = 'master' | 'derivative';
const parseKey = (key: string): { kind: ObjectKind; sha256: string } => {
  const master =
    /^artwork\/assets\/([1-9]\d*)\/versions\/([1-9]\d*)\/masters\/([a-z0-9][a-z0-9_-]{0,63})\/([a-f0-9]{64})$/.exec(
      key,
    );
  const derivative =
    /^artwork\/assets\/([1-9]\d*)\/versions\/([1-9]\d*)\/derivatives\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9_-]{0,63})\/([1-9]\d*)\/([a-f0-9]{64})$/.exec(
      key,
    );
  if (master) return { kind: 'master', sha256: master[4] };
  if (derivative) return { kind: 'derivative', sha256: derivative[6] };
  throw new Error('Invalid artwork object key');
};
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export class ArtworkStorage {
  private readonly _client: S3Client;
  private readonly _signer: S3Client;
  constructor(private readonly _config: StorageConfig) {
    const config = this._config;
    const common = {
      region: config.region,
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
      ignoreConfiguredEndpointUrls: true,
      maxAttempts: 1,
    };
    if (config.mode === 'local') {
      // Validate even when the caller constructs the configuration directly.
      localEndpoint(config.endpoint, false);
      localEndpoint(config.signingEndpoint, true);
      if (
        !/^beerpassport-artwork-local(?:-[a-z0-9-]+)?$/.test(config.bucket) ||
        config.accessKey.length < 8 ||
        config.secretKey.length < 16
      ) {
        throw new Error('Invalid local artwork configuration');
      }
      const credentials = { accessKeyId: config.accessKey, secretAccessKey: config.secretKey };
      this._client = new S3Client({
        ...common,
        credentials,
        endpoint: config.endpoint,
        forcePathStyle: true,
      });
      this._signer = new S3Client({
        ...common,
        credentials,
        endpoint: config.signingEndpoint,
        forcePathStyle: true,
      });
    } else {
      this._client = new S3Client(common);
      this._signer = this._client;
    }
  }

  async put(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const { kind, sha256 } = parseKey(key);
    if (digest(bytes) !== sha256) throw new Error('Artwork bytes do not match key hash');
    if (!/^image\/[a-z0-9.+-]+$/.test(contentType)) throw new Error('Invalid artwork content type');
    await this._client.send(
      new PutObjectCommand({
        Bucket: this._config.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        Metadata: { sha256, kind },
        IfNoneMatch: '*',
        CacheControl:
          kind === 'derivative' ? 'private, max-age=31536000, immutable' : 'private, no-store',
      }),
      { abortSignal: signal },
    );
  }

  async head(key: string, signal?: AbortSignal) {
    const { kind, sha256 } = parseKey(key);
    const result = await this._client.send(
      new HeadObjectCommand({ Bucket: this._config.bucket, Key: key }),
      { abortSignal: signal },
    );
    if (result.Metadata?.sha256 !== sha256 || result.Metadata?.kind !== kind) {
      throw new Error('Artwork object metadata mismatch');
    }
    return {
      sha256,
      kind,
      size: result.ContentLength,
      contentType: result.ContentType,
      etag: result.ETag,
    };
  }

  async get(key: string, signal?: AbortSignal): Promise<Buffer> {
    const { sha256 } = parseKey(key);
    const result = await this._client.send(
      new GetObjectCommand({ Bucket: this._config.bucket, Key: key }),
      { abortSignal: signal },
    );
    if (!result.Body) throw new Error('Missing artwork body');
    const body = result.Body;
    const abort = () => {
      if (body instanceof Readable) body.destroy(new Error('Artwork read aborted'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) abort();
      const bytes = Buffer.from(await body.transformToByteArray());
      if (digest(bytes) !== sha256) throw new Error('Artwork object hash mismatch');
      return bytes;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  // Call only after the application has authorized access to this derivative.
  // Masters never receive delivery URLs; bucket access remains private.
  async signDerivative(key: string, expiresIn: number): Promise<string> {
    return this._signDerivative(key, expiresIn, false);
  }

  async signDerivativeHead(key: string, expiresIn: number): Promise<string> {
    return this._signDerivative(key, expiresIn, true);
  }

  private async _signDerivative(key: string, expiresIn: number, head: boolean): Promise<string> {
    if (parseKey(key).kind !== 'derivative') throw new Error('Master URLs cannot be signed');
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600) {
      throw new Error('Invalid artwork URL lifetime');
    }
    return getSignedUrl(
      this._signer,
      head
        ? new HeadObjectCommand({ Bucket: this._config.bucket, Key: key })
        : new GetObjectCommand({ Bucket: this._config.bucket, Key: key }),
      { expiresIn },
    );
  }

  // The caller must hold its reference/cleanup lock through this operation.
  async deleteUnreferenced(key: string, isReferenced: () => Promise<boolean>): Promise<void> {
    await this.head(key);
    if (await isReferenced()) throw new Error('Artwork object is still referenced');
    await this._client.send(new DeleteObjectCommand({ Bucket: this._config.bucket, Key: key }));
  }

  // Local bootstrap only. Never creates or changes AWS resources.
  async initializeLocalBucket(allowedOrigin: string | string[]): Promise<void> {
    if (this._config.mode !== 'local') throw new Error('Bucket initialization is local only');
    const origins = Array.isArray(allowedOrigin) ? allowedOrigin : [allowedOrigin];
    if (!origins.length || origins.length > 4 || new Set(origins).size !== origins.length)
      throw new Error('Invalid local CORS origins');
    for (const value of origins) {
      const origin = new URL(value);
      if (
        origin.protocol !== 'http:' ||
        !['localhost', '127.0.0.1'].includes(origin.hostname) ||
        origin.origin !== value
      )
        throw new Error('Invalid local CORS origin');
    }
    try {
      await this._client.send(new HeadBucketCommand({ Bucket: this._config.bucket }));
    } catch (error) {
      const e = error as { $metadata?: { httpStatusCode?: number } };
      if (e.$metadata?.httpStatusCode !== 404) throw error;
      await this._client.send(new CreateBucketCommand({ Bucket: this._config.bucket }));
    }
    await this._client.send(
      new PutBucketCorsCommand({
        Bucket: this._config.bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: origins,
              AllowedMethods: ['GET', 'HEAD'],
              AllowedHeaders: ['*'],
              MaxAgeSeconds: 300,
            },
          ],
        },
      }),
    );
  }
}
