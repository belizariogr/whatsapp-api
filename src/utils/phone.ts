import { isNonEmptyString } from './strings.ts';

const DIGITS_ONLY = /\D/g;

export function normalizePhoneNumber(phone: string): string {
    return phone.replace(DIGITS_ONLY, '');
}

/**
 * Brazilian mobile that already existed with 8 digits (starting with 6-9): WhatsApp expects the legacy
 * 12-digit form. Same range as `canonicalPhoneDigits`; the others only exist with the 9th digit.
 */
function stripBrazilNinthDigit(digits: string): string {
    if (digits.startsWith('55') && digits.length === 13 && digits.charAt(4) === '9' && /[6-9]/.test(digits.charAt(5))) {
        return `${digits.slice(0, 4)}${digits.slice(5)}`;
    }
    return digits;
}

/** Chats addressed by something other than a phone number: their digits are not a phone. */
const NON_PHONE_JID = /@(g\.us|lid|broadcast|newsletter)$/;

/** Destination JID of a phone number, or of a group / LID JID as returned by GET /chats. */
export function toWhatsAppJid(phone: string): string {
    if (NON_PHONE_JID.test(phone.trim())) {
        if (!isValidRecipient(phone)) throw new Error('Invalid recipient');
        return canonicalJid(phone);
    }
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

/** Message recipient: a phone number, or the JID of a group or LID chat. */
export function isValidRecipient(value: unknown): value is string {
    if (!isNonEmptyString(value)) return false;
    if (NON_PHONE_JID.test(value.trim())) return isWhatsAppJid(value) && /@(g\.us|lid)$/.test(value.trim());
    return isValidPhoneNumber(value);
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
