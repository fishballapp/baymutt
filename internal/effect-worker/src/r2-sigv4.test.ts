import * as Redacted from 'effect/Redacted';
import { describe, expect, it } from 'vitest';
import {
  copySource,
  presignGetUrl,
  presignPutUrl,
  type R2Creds,
  signedControlHeaders,
} from './r2-sigv4';

const creds: R2Creds = {
  accessKeyId: 'AKIAEXAMPLE0000000000',
  secretAccessKey: Redacted.make('wJalrXUtnFEMI0000EXAMPLEKEY'),
  host: 'acc123.r2.cloudflarestorage.com',
  bucket: 'media-bucket',
};

const FIXED = Temporal.Instant.from('2026-06-22T00:00:00.000Z').epochMilliseconds;

describe('presignPutUrl', () => {
  it('matches an independent SigV4 signer for a multipart part', async () => {
    const url = await presignPutUrl({
      creds: { ...creds, bucket: 'dynm-link-files' },
      key: 'uploads/user_1/01J/big file.bin',
      expiresInSeconds: 3600,
      now: FIXED,
      part: { uploadId: 'UPLOAD-ID+1', partNumber: 7 },
    });
    expect(url).toContain(
      'https://acc123.r2.cloudflarestorage.com/dynm-link-files/uploads/user_1/01J/big%20file.bin?',
    );
    expect(url).toContain(
      'X-Amz-Credential=AKIAEXAMPLE0000000000%2F20260622%2Fauto%2Fs3%2Faws4_request',
    );
    const params = new URL(url).searchParams;
    expect(params.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(params.get('X-Amz-Date')).toBe('20260622T000000Z');
    expect(params.get('X-Amz-Expires')).toBe('3600');
    expect(params.get('X-Amz-SignedHeaders')).toBe('host');
    expect(params.get('partNumber')).toBe('7');
    expect(params.get('uploadId')).toBe('UPLOAD-ID+1');
    // Checked against aws4fetch (`signQuery: true`), an independent SigV4 signer.
    expect(params.get('X-Amz-Signature')).toBe(
      '43b8ed1cee8cf9d29efcfd5d8a0af0b1d36f9092e9d7cca1b811e45594ac9425',
    );
  });

  it('matches an independent SigV4 signer when binding Content-Type', async () => {
    const presign = (contentType?: string) =>
      presignPutUrl({
        creds,
        key: 'avatars/u.jpg',
        expiresInSeconds: 600,
        now: FIXED,
        contentType,
      });
    const typed = new URL(await presign('image/jpeg')).searchParams;
    expect(typed.get('X-Amz-SignedHeaders')).toBe('content-type;host');
    // Checked against aws4fetch (`allHeaders: true`), an independent SigV4 signer.
    expect(typed.get('X-Amz-Signature')).toBe(
      'e15b2a7def8a0f8bb3e287cbed43e1e1991e6ae06fac2ca3eec555c682fe900e',
    );
    expect(new URL(await presign()).searchParams.get('X-Amz-SignedHeaders')).toBe('host');
  });

  it('omits multipart query params for a single-object upload', async () => {
    const url = await presignPutUrl({
      creds,
      key: 'assets/org_x/asset_y/thumbnail.jpg',
      expiresInSeconds: 3600,
      now: FIXED,
    });
    expect(url).toMatch(
      /^https:\/\/acc123\.r2\.cloudflarestorage\.com\/media-bucket\/assets\/org_x\/asset_y\/thumbnail\.jpg\?.*X-Amz-Signature=[0-9a-f]{64}$/,
    );
    const params = new URL(url).searchParams;
    expect(params.get('X-Amz-SignedHeaders')).toBe('host');
    expect(params.has('partNumber')).toBe(false);
    expect(params.has('uploadId')).toBe(false);
  });

  it('binds a declared content-length, signed in name order', async () => {
    const presign = (contentLength: number) =>
      presignPutUrl({
        creds,
        key: 'uploads/u/clip.mp4',
        expiresInSeconds: 3600,
        now: FIXED,
        contentType: 'video/mp4',
        contentLength,
      });
    const params = new URL(await presign(1024)).searchParams;
    expect(params.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(params.get('X-Amz-Signature')).not.toBe(
      new URL(await presign(1025)).searchParams.get('X-Amz-Signature'),
    );
  });

  it('signs each part number distinctly', async () => {
    const part1 = await presignPutUrl({
      creds,
      key: 'assets/org_x/asset_y/clip.mp4',
      expiresInSeconds: 3600,
      now: FIXED,
      part: { uploadId: 'UPLOAD-ID-1', partNumber: 1 },
    });
    const part2 = await presignPutUrl({
      creds,
      key: 'assets/org_x/asset_y/clip.mp4',
      expiresInSeconds: 3600,
      now: FIXED,
      part: { uploadId: 'UPLOAD-ID-1', partNumber: 2 },
    });
    expect(new URL(part1).searchParams.get('X-Amz-Signature')).not.toBe(
      new URL(part2).searchParams.get('X-Amz-Signature'),
    );
  });

  it('preserves key slashes and percent-encodes RFC 3986 reserved characters per segment', async () => {
    const url = await presignPutUrl({
      creds,
      key: "a b/c+d/!*'()",
      expiresInSeconds: 60,
      now: FIXED,
      part: { uploadId: 'U', partNumber: 1 },
    });
    expect(url).toContain('/media-bucket/a%20b/c%2Bd/%21%2A%27%28%29?');
  });
});

describe('signedControlHeaders', () => {
  it('signs caller-supplied headers in sorted order for a server-side copy', async () => {
    const headers = await signedControlHeaders({
      creds,
      method: 'PUT',
      key: 'uploads/u/a b.txt',
      query: {},
      now: FIXED,
      headers: {
        'x-amz-copy-source': copySource(creds, 'incoming/uploads/u/a b.txt'),
        'cf-copy-destination-if-none-match': '*',
      },
    });
    expect(headers).toMatchObject({
      'x-amz-copy-source': '/media-bucket/incoming/uploads/u/a%20b.txt',
      'cf-copy-destination-if-none-match': '*',
      host: 'acc123.r2.cloudflarestorage.com',
    });
    expect(headers.Authorization).toMatch(
      /SignedHeaders=cf-copy-destination-if-none-match;host;x-amz-content-sha256;x-amz-copy-source;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });
});

describe('presignGetUrl', () => {
  it('matches an independent SigV4 signer for a short-lived read', async () => {
    const url = await presignGetUrl({
      creds,
      key: 'users/u 1/clip.mp4',
      expiresInSeconds: 900,
      now: FIXED,
    });
    expect(url).toContain(
      'https://acc123.r2.cloudflarestorage.com/media-bucket/users/u%201/clip.mp4?',
    );
    const params = new URL(url).searchParams;
    expect(params.get('X-Amz-Expires')).toBe('900');
    expect(params.get('X-Amz-SignedHeaders')).toBe('host');
    // Checked against a node:crypto SigV4 signer written apart from this one.
    expect(params.get('X-Amz-Signature')).toBe(
      'b30fb55e22a0edb4b6f073b2711876d21983af8cd95673bf9e4fdcf1d3d7e4db',
    );
  });
});
