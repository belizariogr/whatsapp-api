import { describe, expect, test } from 'bun:test';
import { proto } from '@whiskeysockets/baileys';
import {
    extractHistoryEdit,
    extractMessageDetails,
    extractRevokeTarget,
    messageStatusName,
} from '../../../src/utils/message-content.ts';

describe('utils/message-content extractMessageDetails', () => {
    test('plain conversation', () => {
        expect(extractMessageDetails({ conversation: 'Olá' })).toEqual({
            messageType: 'conversation',
            text: 'Olá',
            mediaType: null,
            mimetype: null,
            fileName: null,
            fileLength: null,
            quotedMessageId: null,
        });
    });

    test('extended text with reply reference', () => {
        const details = extractMessageDetails({
            extendedTextMessage: { text: 'sim', contextInfo: { stanzaId: 'ABC123' } },
        });
        expect(details?.text).toBe('sim');
        expect(details?.quotedMessageId).toBe('ABC123');
    });

    test('ignores sender key distribution when picking the type', () => {
        const details = extractMessageDetails({
            senderKeyDistributionMessage: { groupId: 'x' },
            conversation: 'no grupo',
        } as proto.IMessage);
        expect(details?.messageType).toBe('conversation');
        expect(details?.text).toBe('no grupo');
    });

    test('unwraps ephemeral and view-once wrappers', () => {
        const details = extractMessageDetails({
            ephemeralMessage: {
                message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'foto', mimetype: 'image/jpeg' } } } },
            },
        });
        expect(details).toMatchObject({ messageType: 'imageMessage', mediaType: 'image', text: 'foto', mimetype: 'image/jpeg' });
    });

    test('document with caption keeps file name', () => {
        const details = extractMessageDetails({
            documentWithCaptionMessage: {
                message: {
                    documentMessage: { fileName: 'nota.pdf', mimetype: 'application/pdf', caption: 'segue' },
                },
            },
        });
        expect(details).toMatchObject({
            messageType: 'documentMessage',
            mediaType: 'document',
            fileName: 'nota.pdf',
            text: 'segue',
        });
    });

    test('audio has media but no text', () => {
        expect(extractMessageDetails({ audioMessage: { mimetype: 'audio/ogg; codecs=opus' } })).toMatchObject({
            mediaType: 'audio',
            text: null,
            mimetype: 'audio/ogg; codecs=opus',
        });
    });

    test('location becomes readable text', () => {
        const details = extractMessageDetails({
            locationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'Escritório' },
        });
        expect(details?.text).toBe('Escritório\n-23.5,-46.6');
    });

    test('reaction references the reacted message; removed reaction is ignored', () => {
        expect(
            extractMessageDetails({ reactionMessage: { text: '👍', key: { id: 'TARGET' } } }),
        ).toMatchObject({ messageType: 'reactionMessage', text: '👍', quotedMessageId: 'TARGET' });
        expect(extractMessageDetails({ reactionMessage: { text: '', key: { id: 'TARGET' } } })).toBeNull();
    });

    test('poll lists options', () => {
        const details = extractMessageDetails({
            pollCreationMessageV3: { name: 'Almoço?', options: [{ optionName: 'Sim' }, { optionName: 'Não' }] },
        });
        expect(details?.text).toBe('Almoço?\n- Sim\n- Não');
    });

    test('edited message returns the new content', () => {
        const details = extractMessageDetails({
            editedMessage: { message: { protocolMessage: { editedMessage: { conversation: 'corrigido' } } } },
        } as proto.IMessage);
        // normalize unwraps editedMessage → protocolMessage, which is not conversation content
        expect(details).toBeNull();
        expect(extractMessageDetails({ editedMessage: { message: { conversation: 'corrigido' } } })?.text).toBe(
            'corrigido',
        );
    });

    test('protocol-only and empty messages are ignored', () => {
        expect(extractMessageDetails({ protocolMessage: { type: 0 } })).toBeNull();
        expect(extractMessageDetails(null)).toBeNull();
        expect(extractMessageDetails({})).toBeNull();
    });

    test('messageStatusName', () => {
        expect(messageStatusName(2)).toBe('sent');
        expect(messageStatusName(3)).toBe('delivered');
        expect(messageStatusName(4)).toBe('read');
        expect(messageStatusName(undefined)).toBeNull();
        expect(messageStatusName(99)).toBeNull();
    });

    test('messageContextInfo before the content (real protobuf order) is ignored', () => {
        const decoded = proto.Message.decode(
            proto.Message.encode({
                messageContextInfo: { messageSecret: new Uint8Array(32) },
                pollCreationMessageV3: { name: 'Almoço?', options: [{ optionName: 'Sim' }] },
            }).finish(),
        );
        expect(Object.keys(decoded)[0]).toBe('messageContextInfo');
        expect(extractMessageDetails(decoded)).toMatchObject({
            messageType: 'pollCreationMessageV3',
            text: 'Almoço?\n- Sim',
        });
    });

    test('empty primary fields fall back to the alternative field', () => {
        expect(
            extractMessageDetails({ documentMessage: { fileName: '', title: 'Relatório', fileLength: 2048 } }),
        ).toMatchObject({ fileName: 'Relatório', fileLength: 2048 });
        expect(
            extractMessageDetails({ buttonsResponseMessage: { selectedDisplayText: '', selectedButtonId: 'btn-1' } })?.text,
        ).toBe('btn-1');
    });

    test('extractHistoryEdit returns the edited target and its new content', () => {
        expect(
            extractHistoryEdit({
                protocolMessage: { type: 14, key: { id: 'ORIG' }, editedMessage: { conversation: 'novo' } },
            }),
        ).toMatchObject({ targetMessageId: 'ORIG', details: { text: 'novo' } });
        expect(
            extractHistoryEdit({
                protocolMessage: { type: 14, key: { id: 'ORIG' }, editedMessage: { conversation: 'x' }, timestampMs: 1700000000123 },
            })?.timestampMs,
        ).toBe(1700000000123);
        expect(extractHistoryEdit({ protocolMessage: { type: 0, key: { id: 'X' } } })).toBeNull();
        expect(extractHistoryEdit({ conversation: 'oi' })).toBeNull();
    });

    test('extractRevokeTarget returns the revoked id of a raw delete-for-everyone', () => {
        expect(extractRevokeTarget({ protocolMessage: { type: 0, key: { id: 'GONE' } } })).toEqual({
            id: 'GONE',
            fromMe: null,
            participant: null,
        });
        expect(
            extractRevokeTarget({ protocolMessage: { type: 0, key: { id: 'G', fromMe: false, participant: 'p@s.whatsapp.net' } } }),
        ).toEqual({ id: 'G', fromMe: false, participant: 'p@s.whatsapp.net' });
        expect(extractRevokeTarget({ protocolMessage: { type: 14, key: { id: 'X' } } })).toBeNull();
        expect(extractRevokeTarget({ conversation: 'oi' })).toBeNull();
    });
});

test('a scheduled message still encrypted is not stored (the real one arrives at its time)', () => {
    expect(extractMessageDetails({ conditionalRevealMessage: { revealKeyId: 'k' } })).toBeNull();
});
