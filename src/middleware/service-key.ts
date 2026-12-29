import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context, Next } from 'hono';
import { env } from '../config/env.ts';
import { jsonError } from '../utils/response.ts';

export const SERVICE_KEY_HEADER = 'X-Service-Key';

function digest(value: string): Buffer {
    return createHash('sha256').update(value).digest();
}

/**
 * Restricts a route to the backend that calls this API. The JWT alone only proves the tenant: any
 * employee's browser holds one, so stored conversations also require this server-to-server key
 * (the caller checks the user's permission). Without a configured key the routes stay closed.
 * A conversation read token already proves it: only the holder of the key can sign one (`auth.ts`).
 */
export function requireServiceKey(expected: string = env.serviceApiKey) {
    return async (c: Context, next: Next) => {
        if (c.get('readChatJid')) return await next();
        if (!expected) {
            return jsonError(c, 'SERVICE_KEY_NOT_CONFIGURED', 'SERVICE_API_KEY is not configured on the server', 503);
        }
        const received = c.req.header(SERVICE_KEY_HEADER) ?? '';
        if (!timingSafeEqual(digest(received), digest(expected))) {
            return jsonError(c, 'FORBIDDEN', `Missing or invalid ${SERVICE_KEY_HEADER} header`, 403);
        }
        await next();
    };
}
