import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { Readable } from 'stream';

import { objectStorage } from './client';

export async function uploadToS3(key: string, body: Buffer, contentType: string) {
  const { client, bucket } = objectStorage();
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function deleteFromS3(key: string) {
  const { client, bucket } = objectStorage();
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export async function streamFromS3(key: string) {
  const { client, bucket } = objectStorage();
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return {
    body: res.Body as Readable,
    contentType: res.ContentType ?? 'application/octet-stream',
    contentLength: res.ContentLength,
  };
}
