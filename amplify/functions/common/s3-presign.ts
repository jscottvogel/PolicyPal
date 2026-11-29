/**
 * Minimal AWS SigV4 query-string presigner for S3 (GET/PUT/HEAD/DELETE). No SDK dependency:
 * @aws-sdk/s3-request-presigner isn't installed and the signature is small and well specified
 * (https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html).
 */
import { createHash, createHmac } from 'crypto';

export interface Creds { accessKeyId: string; secretAccessKey: string; sessionToken?: string | null }
export interface PresignArgs {
    method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
    bucket: string;
    key: string;
    region: string;
    expiresSeconds?: number;
    now?: Date;
    creds?: Creds;
    /** Override host (tests / path-style endpoints). Defaults to virtual-hosted `${bucket}.s3.${region}.amazonaws.com`. */
    host?: string;
    /** Extra signed query params (e.g. response-content-disposition). */
    query?: Record<string, string>;
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s, 'utf8').digest();
/** RFC 3986 encoding as required by SigV4 (keeps unreserved chars only). */
export const uriEncode = (s: string, keepSlash = false) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
        .replace(keepSlash ? /%2F/g : /$^/, '/');

export const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export function envCreds(): Creds {
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID, secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) throw new Error('AWS credentials unavailable for presigning');
    return { accessKeyId, secretAccessKey, sessionToken: process.env.AWS_SESSION_TOKEN ?? null };
}

export function presignS3(a: PresignArgs): string {
    const creds = a.creds ?? envCreds();
    const now = a.now ?? new Date();
    const ts = amzDate(now), day = ts.slice(0, 8);
    const host = a.host ?? `${a.bucket}.s3.${a.region}.amazonaws.com`;
    const scope = `${day}/${a.region}/s3/aws4_request`;
    const expires = Math.min(Math.max(Math.round(a.expiresSeconds ?? 900), 1), 604800);
    const q: Record<string, string> = {
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': `${creds.accessKeyId}/${scope}`,
        'X-Amz-Date': ts,
        'X-Amz-Expires': String(expires),
        'X-Amz-SignedHeaders': 'host',
        ...(creds.sessionToken ? { 'X-Amz-Security-Token': creds.sessionToken } : {}),
        ...(a.query ?? {}),
    };
    const canonicalQuery = Object.keys(q).sort().map((k) => `${uriEncode(k)}=${uriEncode(q[k])}`).join('&');
    const path = '/' + uriEncode(a.key.replace(/^\/+/, ''), true);
    const canonicalRequest = [a.method, path, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', ts, scope, sha256(canonicalRequest)].join('\n');
    const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, day), a.region), 's3'), 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
    return `https://${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
