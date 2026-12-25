import { S3Client } from '@aws-sdk/client-s3';

let storage: { client: S3Client; bucket: string } | undefined;

/** The one object store this deployment uses. Built on first use, so that importing it needs no configuration. */
export function objectStorage() {
  storage ??= {
    client: new S3Client({
      region: process.env.AWS_S3_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
      },
      // Required for R2 and other S3-compatible providers
      ...(process.env.AWS_S3_ENDPOINT ? { endpoint: process.env.AWS_S3_ENDPOINT, forcePathStyle: true } : {}),
    }),
    bucket: process.env.AWS_S3_BUCKET ?? '',
  };
  return storage;
}
