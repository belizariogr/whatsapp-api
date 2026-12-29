import { describe, expect, test } from 'bun:test';
import {
    canonicalJid,
    isValidPhoneNumber,
    isValidRecipient,
    normalizePhoneNumber,
    resolveChatJid,
    toWhatsAppJid,
    toWhatsAppJids,
} from '../../../src/utils/phone.ts';
import { formatTestPhone, testJid, testPhone } from '../../helpers/phone.ts';

describe('utils/phone', () => {
    test('normalizePhoneNumber removes non-digits', () => {
        expect(normalizePhoneNumber(formatTestPhone())).toBe(testPhone);
    });

    test('toWhatsAppJid', () => {
        expect(toWhatsAppJid(testPhone)).toBe(testJid);
    });

    test('isValidPhoneNumber', () => {
        expect(isValidPhoneNumber(testPhone)).toBe(true);
        expect(isValidPhoneNumber('123')).toBe(false);
        expect(isValidPhoneNumber('')).toBe(false);
    });

    test('replies to group and LID chats keep their JID (their digits are not a phone)', () => {
        expect(toWhatsAppJid('123456789012345@lid')).toBe('123456789012345@lid');
        expect(toWhatsAppJid('120363041234567890@g.us')).toBe('120363041234567890@g.us');
        expect(isValidRecipient('123456789012345@lid')).toBe(true);
        expect(isValidRecipient('120363041234567890@g.us')).toBe(true);
        expect(isValidRecipient(testPhone)).toBe(true);
        expect(isValidRecipient('5511999887766@s.whatsapp.net')).toBe(true);
        expect(isValidRecipient('status@broadcast')).toBe(false);
        expect(isValidRecipient('123456789012345@newsletter')).toBe(false);
        expect(() => toWhatsAppJid('status@broadcast')).toThrow('Invalid recipient');
    });

    test('toWhatsAppJids', () => {
        expect(toWhatsAppJids([testPhone, testPhone])).toEqual([testJid, testJid]);
    });

    test('toWhatsAppJid throws on invalid phone', () => {
        expect(() => toWhatsAppJid('')).toThrow('Invalid phone number');
    });

    test('toWhatsAppJid strips ninth digit from Brazilian mobile numbers', () => {
        expect(toWhatsAppJid('5511999887766')).toBe('551199887766@s.whatsapp.net');
        expect(toWhatsAppJid('+55 (11) 99988-7766')).toBe('551199887766@s.whatsapp.net');
    });

    test('toWhatsAppJid keeps the ninth digit when the number never had an 8-digit form', () => {
        expect(toWhatsAppJid('5511951234567')).toBe('5511951234567@s.whatsapp.net');
        expect(toWhatsAppJid('5511960001122')).toBe('551160001122@s.whatsapp.net');
    });

    test('a message sent to a Brazilian mobile is stored in the chat the reader resolves', () => {
        for (const next of '0123456789') {
            const phone = `55119${next}1234567`;
            expect(canonicalJid(toWhatsAppJid(phone))).toBe(resolveChatJid(phone)!);
        }
    });

    test('toWhatsAppJid keeps Brazilian landline and already-normalized numbers', () => {
        expect(toWhatsAppJid('551133334444')).toBe('551133334444@s.whatsapp.net');
        expect(toWhatsAppJid('551199887766')).toBe('551199887766@s.whatsapp.net');
    });

    test('toWhatsAppJid does not change non-Brazilian numbers', () => {
        expect(toWhatsAppJid('14155552671')).toBe('14155552671@s.whatsapp.net');
    });
});
