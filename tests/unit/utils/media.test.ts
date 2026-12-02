import { describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import {
    ByteLimitExceededError,
    createByteLimitStream,
    createMediaDecryptStream,
    resolveTrustedMediaUrl,
    sanitizeMimetype,
} from '../../../src/utils/media.ts';

describe('utils/media', () => {
    test('resolveTrustedMediaUrl follows Baileys host rules but only for WhatsApp hosts', () => {
        expect(resolveTrustedMediaUrl({ directPath: '/v/t62/abc' })).toBe('https://mmg.whatsapp.net/v/t62/abc');
        expect(resolveTrustedMediaUrl({ url: 'https://a.whatsapp.net/x', directPath: '/v/abc' })).toBe(
            'https://mmg.whatsapp.net/v/abc',
        );
        expect(resolveTrustedMediaUrl({ url: 'https://media-gru1-1.cdn.whatsapp.net/x', directPath: '/v/abc' })).toBe(
            'https://media-gru1-1.cdn.whatsapp.net/v/abc',
        );
        expect(resolveTrustedMediaUrl({ url: 'https://mmg.whatsapp.net/d/f/abc' })).toBe('https://mmg.whatsapp.net/d/f/abc');
    });

    test('resolveTrustedMediaUrl rejects sender-chosen hosts and schemes', () => {
        expect(resolveTrustedMediaUrl({ url: 'http://169.254.169.254/latest', directPath: '/v/abc' })).toBeNull();
        expect(resolveTrustedMediaUrl({ url: 'https://evil.com/x', directPath: '/v/abc' })).toBeNull();
        expect(resolveTrustedMediaUrl({ url: 'https://whatsapp.net.evil.com/x' })).toBeNull();
        expect(resolveTrustedMediaUrl({ url: 'http://mmg.whatsapp.net/x' })).toBeNull();
        expect(resolveTrustedMediaUrl({ directPath: '@evil.com/x' })).toBeNull();
        expect(resolveTrustedMediaUrl({})).toBeNull();
    });

    test('sanitizeMimetype keeps plain type/subtype only', () => {
        expect(sanitizeMimetype('image/jpeg')).toBe('image/jpeg');
        expect(sanitizeMimetype('audio/ogg; codecs=opus')).toBe('audio/ogg');
        expect(sanitizeMimetype('Text/HTML')).toBe('text/html');
        expect(sanitizeMimetype('text/html\r\nSet-Cookie: x')).toBe('application/octet-stream');
        expect(sanitizeMimetype('')).toBe('application/octet-stream');
        expect(sanitizeMimetype(null)).toBe('application/octet-stream');
    });

    test('createByteLimitStream passes data under the limit and fails above it', async () => {
        const ok: Buffer[] = [];
        for await (const chunk of Readable.from([Buffer.alloc(3), Buffer.alloc(2)]).pipe(createByteLimitStream(5))) {
            ok.push(chunk as Buffer);
        }
        expect(Buffer.concat(ok).length).toBe(5);

        const consume = async () => {
            for await (const _ of Readable.from([Buffer.alloc(4), Buffer.alloc(4)]).pipe(createByteLimitStream(5))) {
                // drain
            }
        };
        await expect(consume()).rejects.toBeInstanceOf(ByteLimitExceededError);
    });

    test('createMediaDecryptStream decrypts chunked input and drops the trailing MAC', async () => {
        const key = randomBytes(32);
        const iv = randomBytes(16);
        const plain = randomBytes(1000);
        const cipher = createCipheriv('aes-256-cbc', key, iv);
        const encrypted = Buffer.concat([cipher.update(plain), cipher.final(), randomBytes(10)]);
        // odd chunk sizes so blocks are split across chunks
        const chunks = [encrypted.subarray(0, 7), encrypted.subarray(7, 500), encrypted.subarray(500)];
        const out: Buffer[] = [];
        for await (const chunk of Readable.from(chunks).pipe(createMediaDecryptStream(key, iv))) {
            out.push(chunk as Buffer);
        }
        expect(Buffer.concat(out).equals(plain)).toBe(true);
    });
});
