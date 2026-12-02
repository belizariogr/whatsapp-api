import { isNonEmptyString } from './strings.ts';

const DIGITS_ONLY = /\D/g;

export function normalizePhoneNumber(phone: string): string {
    return phone.replace(DIGITS_ONLY, '');
}

/** Brazilian mobile: 55 + DDD (2) + 9 + 8 digits. WhatsApp expects the legacy 12-digit form. */
function stripBrazilNinthDigit(digits: string): string {
    if (digits.startsWith('55') && digits.length === 13 && digits.charAt(4) === '9') {
        return `${digits.slice(0, 4)}${digits.slice(5)}`;
    }
    return digits;
}

export function toWhatsAppJid(phone: string): string {
    const digits = stripBrazilNinthDigit(normalizePhoneNumber(phone));
    if (!digits) {
        throw new Error('Invalid phone number');
    }
    return `${digits}@s.whatsapp.net`;
}

export function isValidPhoneNumber(phone: unknown): phone is string {
    if (!isNonEmptyString(phone)) return false;
    const digits = normalizePhoneNumber(phone);
    return digits.length >= 10 && digits.length <= 15;
}

export function toWhatsAppJids(phones: string[]): string[] {
    return phones.map(toWhatsAppJid);
}

const PN_SERVER = 's.whatsapp.net';
const JID_PATTERN = /^[\w.:-]+@(s\.whatsapp\.net|g\.us|lid|broadcast|newsletter)$/;
const MAX_JID_LENGTH = 128;

export function isWhatsAppJid(value: unknown): value is string {
    return (
        typeof value === 'string' && value.length <= MAX_JID_LENGTH && JID_PATTERN.test(value.trim())
    );
}

export function isGroupJid(jid: string): boolean {
    return jid.endsWith('@g.us');
}

/** Returns the phone digits of a user JID (`5511...@s.whatsapp.net` → `5511...`), or null. */
export function jidToPhoneNumber(jid: string | null | undefined): string | null {
    if (!jid) return null;
    const [user, server] = jid.split('@');
    if (server !== PN_SERVER || !user) return null;
    return user.split(':')[0] ?? null;
}

/**
 * Canonical storage form of a phone number. Brazilian mobiles exist on WhatsApp both with and
 * without the 9th digit (55 + DDD + 8 digits starting with 6-9), so the 12-digit legacy form is
 * expanded to the 13-digit form. Every other number is returned unchanged.
 */
export function canonicalPhoneDigits(digits: string): string {
    if (digits.startsWith('55') && digits.length === 12 && /[6-9]/.test(digits.charAt(4))) {
        return `${digits.slice(0, 4)}9${digits.slice(4)}`;
    }
    return digits;
}

/**
 * Canonical storage JID: drops the device suffix (`:12`) and canonicalizes phone-number JIDs.
 * Group, LID, broadcast and newsletter JIDs keep their user part.
 */
export function canonicalJid(jid: string): string {
    const [userPart = '', server = ''] = jid.trim().split('@');
    const user = userPart.split(':')[0] ?? '';
    if (server === PN_SERVER) {
        return `${canonicalPhoneDigits(user)}@${PN_SERVER}`;
    }
    return `${user}@${server}`;
}

/** WhatsApp account id (canonical phone digits) from a user JID or phone, or null. */
export function toAccountId(value: string | null | undefined): string | null {
    if (!value) return null;
    const user = value.split('@')[0]?.split(':')[0] ?? '';
    const digits = normalizePhoneNumber(user);
    return digits ? canonicalPhoneDigits(digits) : null;
}

/**
 * Resolves a chat reference (phone number or JID) into its canonical storage JID,
 * or null when the input is invalid.
 */
export function resolveChatJid(input: string | null | undefined): string | null {
    const value = input?.trim() ?? '';
    if (!value) return null;
    if (value.includes('@')) {
        return isWhatsAppJid(value) ? canonicalJid(value) : null;
    }
    if (!isValidPhoneNumber(value)) return null;
    return `${canonicalPhoneDigits(normalizePhoneNumber(value))}@${PN_SERVER}`;
}
