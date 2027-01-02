/**
 * Where the recorded sample blocks go: S3 (or anything that speaks its API, such as MinIO or SeaweedFS), or a folder on disk.
 * Blocks are written once and never changed; each one's SHA-256 is kept in the database and checked on every read.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export interface BlobStore {
  readonly kind: 's3' | 'folder';
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
}

export interface S3Options {
  endpoint?: string;
  region?: string;
  bucket: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

/** A folder: each key is a file under it. Writes go to a temporary file first, so a block is never half there. */
export function folderStore(root: string): BlobStore {
  const base = resolve(root);
  const path = (key: string) => {
    const p = resolve(join(base, key));
    if (!p.startsWith(base + sep)) throw new Error(`block key outside the store: ${key}`);
    return p;
  };
  return {
    kind: 'folder',
    async put(key, bytes) {
      const p = path(key);
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, p);
    },
    async get(key) {
      return new Uint8Array(await readFile(path(key)));
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
  };
}

/** S3, or an S3-compatible store (MinIO, SeaweedFS) with `endpoint` (path-style addressing). The bucket is made if it does not exist. */
export async function s3Store(o: S3Options): Promise<BlobStore> {
  const s3 = await import('@aws-sdk/client-s3');
  const client = new s3.S3Client({
    region: o.region ?? 'us-east-1',
    ...(o.endpoint ? { endpoint: o.endpoint, forcePathStyle: true } : {}),
    ...(o.accessKeyId && o.secretAccessKey ? { credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey } } : {}),
  });
  // the store may still be starting (in compose, say): try for half a minute
  for (let attempt = 1; ; attempt++) {
    try {
      await client.send(new s3.HeadBucketCommand({ Bucket: o.bucket }));
      break;
    } catch {
      try {
        await client.send(new s3.CreateBucketCommand({ Bucket: o.bucket }));
        break;
      } catch (e) {
        const name = (e as { name?: string }).name;
        if (name === 'BucketAlreadyOwnedByYou' || name === 'BucketAlreadyExists') break;
        if (attempt >= 30) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  return {
    kind: 's3',
    async put(key, bytes) {
      await client.send(new s3.PutObjectCommand({ Bucket: o.bucket, Key: key, Body: bytes, ContentType: 'application/octet-stream' }));
    },
    async get(key) {
      const r = await client.send(new s3.GetObjectCommand({ Bucket: o.bucket, Key: key }));
      return await r.Body!.transformToByteArray();
    },
    async delete(key) {
      await client.send(new s3.DeleteObjectCommand({ Bucket: o.bucket, Key: key }));
    },
  };
}
