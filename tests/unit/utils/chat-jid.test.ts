import { describe, expect, test } from 'bun:test';
import {
    canonicalJid,
    canonicalPhoneDigits,
    isGroupJid,
    isWhatsAppJid,
    jidToPhoneNumber,
    resolveChatJid,
    toAccountId,
} from '../../../src/utils/phone.ts';

describe('utils/phone chat JID helpers', () => {
    test('isWhatsAppJid accepts user, group and lid JIDs (bounded length)', () => {
        expect(isWhatsAppJid('5511988887777@s.whatsapp.net')).toBe(true);
        expect(isWhatsAppJid('5511988887777:3@s.whatsapp.net')).toBe(true);
        expect(isWhatsAppJid('120363000000000000@g.us')).toBe(true);
        expect(isWhatsAppJid('123456789@lid')).toBe(true);
        expect(isWhatsAppJid('foo@bar.com')).toBe(false);
        expect(isWhatsAppJid('5511988887777')).toBe(false);
        expect(isWhatsAppJid(`${'1'.repeat(130)}@lid`)).toBe(false);
    });

    test('isGroupJid', () => {
        expect(isGroupJid('1203@g.us')).toBe(true);
        expect(isGroupJid('5511@s.whatsapp.net')).toBe(false);
    });

    test('jidToPhoneNumber only for phone-number JIDs', () => {
        expect(jidToPhoneNumber('551188887777@s.whatsapp.net')).toBe('551188887777');
        expect(jidToPhoneNumber('551188887777:12@s.whatsapp.net')).toBe('551188887777');
        expect(jidToPhoneNumber('1203@g.us')).toBeNull();
        expect(jidToPhoneNumber('123@lid')).toBeNull();
        expect(jidToPhoneNumber(null)).toBeNull();
    });

    test('canonicalPhoneDigits expands only legacy Brazilian mobiles', () => {
        expect(canonicalPhoneDigits('551188887777')).toBe('5511988887777');
        expect(canonicalPhoneDigits('5511988887777')).toBe('5511988887777');
        expect(canonicalPhoneDigits('5511951234567')).toBe('5511951234567'); // 9 + 5xxx stays
        expect(canonicalPhoneDigits('551133334444')).toBe('551133334444'); // landline
        expect(canonicalPhoneDigits('14155550100')).toBe('14155550100');
    });

    test('canonicalJid drops the device and canonicalizes phone JIDs only', () => {
        expect(canonicalJid('551188887777:4@s.whatsapp.net')).toBe('5511988887777@s.whatsapp.net');
        expect(canonicalJid('42:3@lid')).toBe('42@lid');
        expect(canonicalJid('120363@g.us')).toBe('120363@g.us');
    });

    test('toAccountId accepts JIDs with device and plain phones', () => {
        expect(toAccountId('551190000000:7@s.whatsapp.net')).toBe('5511990000000');
        expect(toAccountId('5511990000000')).toBe('5511990000000');
        expect(toAccountId('5511990000000:7')).toBe('5511990000000');
        expect(toAccountId(null)).toBeNull();
        expect(toAccountId('')).toBeNull();
    });

    test('resolveChatJid: every form of the same Brazilian mobile resolves to one JID', () => {
        const expected = '5511988887777@s.whatsapp.net';
        expect(resolveChatJid('+55 (11) 98888-7777')).toBe(expected);
        expect(resolveChatJid('551188887777')).toBe(expected);
        expect(resolveChatJid('551188887777@s.whatsapp.net')).toBe(expected);
        expect(resolveChatJid('5511988887777:2@s.whatsapp.net')).toBe(expected);
        expect(resolveChatJid('5511951234567')).toBe('5511951234567@s.whatsapp.net');
    });

    test('resolveChatJid: other JIDs pass through; invalid input yields null', () => {
        expect(resolveChatJid('1203@g.us')).toBe('1203@g.us');
        expect(resolveChatJid('14155550100')).toBe('14155550100@s.whatsapp.net');
        expect(resolveChatJid('abc')).toBeNull();
        expect(resolveChatJid('x@example.com')).toBeNull();
        expect(resolveChatJid('')).toBeNull();
    });
});
