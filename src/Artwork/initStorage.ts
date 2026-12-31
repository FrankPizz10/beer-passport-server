import { ArtworkStorage, artworkStorageConfig } from './storage';

async function main(): Promise<void> {
  const origin = process.env.ARTWORK_STORAGE_CORS_ORIGIN;
  if (!origin) throw new Error('ARTWORK_STORAGE_CORS_ORIGIN is required');
  const additional = process.env.ARTWORK_STORAGE_CORS_ADDITIONAL_ORIGINS;
  await new ArtworkStorage(artworkStorageConfig(process.env)).initializeLocalBucket(
    additional ? [origin, ...additional.split(',')] : origin,
  );
}
main().catch((error: Error) => {
  console.error(`Local artwork initialization failed: ${error.message}`);
  process.exitCode = 1;
});
