import { createCipheriv, createHmac } from 'node:crypto';

/** Encrypts media the way WhatsApp stores it: AES-256-CBC ciphertext + 10-byte HMAC-SHA256 MAC. */
export function encryptMedia(plain: Buffer, cipherKey: Uint8Array, iv: Uint8Array, macKey: Uint8Array): Buffer {
    const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const mac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
    return Buffer.concat([ciphertext, mac]);
}
