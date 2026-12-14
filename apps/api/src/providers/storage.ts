/**
 * File storage. The phone uploads straight to storage with a short-lived signed link; the API never
 * streams big files through its own memory (except in "local" mode, for development).
 *  local - files on this server's disk under UPLOAD_DIR; signed links point at /v1/uploads/local/... Tested.
 *  s3    - any S3-compatible store (AWS S3 af-south-1, Cloudflare R2, MinIO). Presigned PUT/GET.
 *          Written against the AWS SDK; not yet run against FUO's bucket.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, stat, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from '../config.js';

export interface SignedUrl { url: string; method: 'PUT' | 'GET'; headers: Record<string, string>; expiresAt: string }
export interface Storage {
  name: string;
  signUpload(key: string, contentType: string, maxBytes: number, ttlS?: number): Promise<SignedUrl>;
  signDownload(key: string, ttlS?: number): Promise<SignedUrl>;
  /** Size in bytes if the object exists, else null. */
  head(key: string): Promise<number | null>;
  remove(key: string): Promise<void>;
}

export class LocalStorage implements Storage {
  name = 'local';
  constructor(private dir: string, private baseUrl: string, private secret: string) {}
  file(key: string) {
    const p = path.resolve(this.dir, key);
    if (!p.startsWith(path.resolve(this.dir) + path.sep)) throw new Error('bad key');
    return p;
  }
  sign(method: string, key: string, exp: number, maxBytes = 0) {
    return createHmac('sha256', this.secret).update(`${method}\n${key}\n${exp}\n${maxBytes}`).digest('base64url');
  }
  verify(method: string, key: string, exp: number, maxBytes: number, sig: string, now = Date.now()) {
    if (!Number.isFinite(exp) || exp * 1000 < now) return false;
    const want = Buffer.from(this.sign(method, key, exp, maxBytes)), got = Buffer.from(sig || '');
    return want.length === got.length && timingSafeEqual(want, got);
  }
  async signUpload(key: string, contentType: string, maxBytes: number, ttlS = 900) {
    const exp = Math.floor(Date.now() / 1000) + ttlS;
    return { url: `${this.baseUrl}/v1/uploads/local/${encodeURI(key)}?exp=${exp}&max=${maxBytes}&sig=${this.sign('PUT', key, exp, maxBytes)}`,
      method: 'PUT' as const, headers: { 'Content-Type': contentType }, expiresAt: new Date(exp * 1000).toISOString() };
  }
  async signDownload(key: string, ttlS = 300) {
    const exp = Math.floor(Date.now() / 1000) + ttlS;
    return { url: `${this.baseUrl}/v1/uploads/local/${encodeURI(key)}?exp=${exp}&max=0&sig=${this.sign('GET', key, exp)}`,
      method: 'GET' as const, headers: {}, expiresAt: new Date(exp * 1000).toISOString() };
  }
  async put(key: string, data: Buffer) { const f = this.file(key); await mkdir(path.dirname(f), { recursive: true }); await writeFile(f, data); }
  async get(key: string) { return readFile(this.file(key)); }
  async head(key: string) { try { return (await stat(this.file(key))).size; } catch { return null; } }
  async remove(key: string) { await rm(this.file(key), { force: true }); }
}

export class S3Storage implements Storage {
  name = 's3';
  private s3: S3Client;
  constructor(private bucket: string, region: string, endpoint?: string) {
    this.s3 = new S3Client({ region, endpoint, forcePathStyle: !!endpoint });
  }
  async signUpload(key: string, contentType: string, maxBytes: number, ttlS = 900) {
    // A presigned PUT cannot cap the size, so the API checks it with head() when the upload is confirmed
    // and deletes anything over maxBytes (see uploads/service.ts confirm()).
    const url = await getSignedUrl(this.s3, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ServerSideEncryption: 'AES256' }),
      { expiresIn: ttlS });
    return { url, method: 'PUT' as const, headers: { 'Content-Type': contentType, 'x-amz-server-side-encryption': 'AES256' },
      expiresAt: new Date(Date.now() + ttlS * 1000).toISOString() };
  }
  async signDownload(key: string, ttlS = 300) {
    const url = await getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: ttlS });
    return { url, method: 'GET' as const, headers: {}, expiresAt: new Date(Date.now() + ttlS * 1000).toISOString() };
  }
  async head(key: string) {
    try { return (await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }))).ContentLength ?? 0; } catch { return null; }
  }
  async remove(key: string) { await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }
}

export function createStorage(cfg: Config): Storage {
  if (cfg.STORAGE_PROVIDER === 's3') {
    if (!cfg.S3_BUCKET) throw new Error('S3_BUCKET is required');
    return new S3Storage(cfg.S3_BUCKET, cfg.S3_REGION, cfg.S3_ENDPOINT);
  }
  return new LocalStorage(cfg.UPLOAD_DIR, cfg.PUBLIC_URL, cfg.JWT_SECRET);
}
