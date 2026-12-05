import { createDecipheriv, createHmac, timingSafeEqual, type Decipheriv } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

/** WhatsApp media is only ever downloaded from these HTTPS hosts (never sender-chosen ones). */
const TRUSTED_MEDIA_HOST_SUFFIXES = ['.whatsapp.net'];
/** Placeholder host some messages carry; Baileys replaces it with its default media host. */
const PLACEHOLDER_MEDIA_HOST = 'a.whatsapp.net';
const DEFAULT_MEDIA_HOST = 'mmg.whatsapp.net';

const SAFE_MIMETYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const FALLBACK_MIMETYPE = 'application/octet-stream';

export interface DownloadableMediaRef {
    url?: string | null;
    directPath?: string | null;
}

export function isTrustedMediaHost(host: string): boolean {
    const normalized = host.toLowerCase();
    return TRUSTED_MEDIA_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/**
 * Resolves the URL Baileys will fetch for a media reference (same rules as
 * `downloadContentFromMessage`) and returns it only when it points to a trusted WhatsApp host.
 */
export function resolveTrustedMediaUrl(media: DownloadableMediaRef): string | null {
    let urlHost: string | null = null;
    let parsedUrl: URL | null = null;
    if (media.url) {
        try {
            parsedUrl = new URL(media.url);
            urlHost = parsedUrl.host === PLACEHOLDER_MEDIA_HOST ? null : parsedUrl.host;
        } catch {
            parsedUrl = null;
        }
    }

    if (media.directPath) {
        if (!media.directPath.startsWith('/')) return null;
        const host = urlHost ?? DEFAULT_MEDIA_HOST;
        return isTrustedMediaHost(host) ? `https://${host}${media.directPath}` : null;
    }

    if (parsedUrl && parsedUrl.protocol === 'https:' && isTrustedMediaHost(parsedUrl.host)) {
        return parsedUrl.toString();
    }
    return null;
}

/** Content-Type safe to serve: a plain `type/subtype` (parameters dropped) or octet-stream. */
export function sanitizeMimetype(mimetype: string | null | undefined): string {
    const base = mimetype?.split(';')[0]?.trim().toLowerCase() ?? '';
    return SAFE_MIMETYPE.test(base) ? base : FALLBACK_MIMETYPE;
}

export class ByteLimitExceededError extends Error {
    constructor(readonly maxBytes: number) {
        super(`Stream exceeded ${maxBytes} bytes`);
        this.name = 'ByteLimitExceededError';
    }
}

/** Pass-through stream that fails once more than `maxBytes` flow through it. */
export function createByteLimitStream(maxBytes: number): Transform {
    let total = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
            total += chunk.length;
            if (total > maxBytes) {
                callback(new ByteLimitExceededError(maxBytes));
                return;
            }
            callback(null, chunk);
        },
    });
}

const AES_BLOCK_SIZE = 16;

/** WhatsApp media ends with the first 10 bytes of HMAC-SHA256(macKey, iv || ciphertext). */
const MEDIA_MAC_LENGTH = 10;

/** The downloaded media is truncated or its MAC does not match (tampered or corrupted). */
export class MediaIntegrityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MediaIntegrityError';
    }
}

/**
 * Decrypts WhatsApp media (AES-256-CBC) and checks the trailing 10-byte MAC (same as Baileys
 * 7.0.2). Decrypted bytes stream out before the MAC is known: the data is trusted only when the
 * stream ends without an error (`MediaIntegrityError` on a bad or missing MAC).
 */
export function createMediaDecryptStream(cipherKey: Uint8Array, iv: Uint8Array, macKey: Uint8Array): Transform {
    let pending: Buffer = Buffer.alloc(0);
    let aes: Decipheriv | null = null;
    const hmac = createHmac('sha256', macKey).update(iv);
    return new Transform({
        transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
            const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            // hold back the last bytes: they may be the MAC itself
            const available = Math.max(data.length - MEDIA_MAC_LENGTH, 0);
            const usable = Math.floor(available / AES_BLOCK_SIZE) * AES_BLOCK_SIZE;
            // copy: the source may reuse the chunk's memory after this callback
            pending = Buffer.from(data.subarray(usable));
            try {
                const block = data.subarray(0, usable);
                hmac.update(block);
                aes ??= createDecipheriv('aes-256-cbc', cipherKey, iv);
                callback(null, aes.update(block));
            } catch (error) {
                callback(error as Error);
            }
        },
        flush(callback: TransformCallback) {
            try {
                if (pending.length !== MEDIA_MAC_LENGTH) {
                    throw new MediaIntegrityError('Media file is truncated or malformed');
                }
                const expected = hmac.digest().subarray(0, MEDIA_MAC_LENGTH);
                if (!timingSafeEqual(expected, pending)) throw new MediaIntegrityError('Media MAC mismatch');
                if (!aes) throw new MediaIntegrityError('Media file is empty');
                callback(null, aes.final());
            } catch (error) {
                callback(error as Error);
            }
        },
    });
}
