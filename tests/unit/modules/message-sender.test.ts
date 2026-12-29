import { describe, expect, test, mock, beforeEach } from 'bun:test';
import type { BinaryNode, proto, WASocket } from '@whiskeysockets/baileys';
import type { SendResult } from '../../../src/modules/types.ts';
import { testJid, testPhone } from '../../helpers/phone.ts';

type RelayMessageArgs = [
    string,
    proto.IMessage,
    { messageId?: string; additionalNodes?: BinaryNode[] },
];

const mockRelayMessage = mock((_jid: string, _message: proto.IMessage, _options?: RelayMessageArgs[2]) =>
    Promise.resolve('msg-123'),
);
const mockSendMessage = mock((_jid: string, _content: unknown) =>
    Promise.resolve({ key: { id: 'msg-123' } }),
);

const mockEmit = mock((_event: string, _data: unknown) => true);

const mockSocket = {
    sendMessage: mockSendMessage,
    relayMessage: mockRelayMessage,
    ev: { emit: mockEmit },
    user: { id: testJid },
} as unknown as WASocket;

// keep the module's other exports: the mock applies to every test file of the run
const realConnectionManager = { ...(await import('../../../src/modules/connection-manager.ts')) };
mock.module('../../../src/modules/connection-manager.ts', () => ({
    ...realConnectionManager,
    // inherits the real manager's other methods (other test files spy on them)
    whatsappManager: Object.assign(Object.create(realConnectionManager.whatsappManager), {
        ensureConnected: () => Promise.resolve(mockSocket),
    }),
}));

const mockQuotable = mock((_tenant: number, _jid: string, id: string) =>
    id === 'fora' ? Promise.reject(new Error('Message not found')) : Promise.resolve({ key: { id, remoteJid: testJid }, message: { conversation: 'Oi' } }),
);
const realReader = { ...(await import('../../../src/modules/message-reader.ts')) };
mock.module('../../../src/modules/message-reader.ts', () => ({ ...realReader, getQuotableMessage: mockQuotable }));

const {
    sendTextMessage,
    sendLinkMessage,
    sendLinkButtonMessage,
    sendBulkMessage,
    sendImageMessage,
    sendMediaMessage,
    sendPdfMessage,
} = await import('../../../src/modules/message-sender.ts');

const TEST_IMAGE_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const TEST_PDF_BASE64 =
    'JVBERi0xLjAKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFszIDAgUl0KL0NvdW50IDEKPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL1BhZ2UKL01lZGlhQm94IFswIDAgMyAzXQo+PgplbmRvYmoKeHJlZgowIDQKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTIgMDAwMDAgbiAKMDAwMDAwMDEwMSAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDQKL1Jvb3QgMSAwIFIKPj4Kc3RhcnR4cmVmCjE0OQolJUVPRgo=';

function expectSendResult(result: SendResult, expectedMessageId = 'msg-123'): void {
    expect(result.to).toBe(testPhone);
    expect(result.jid).toBe(testJid);
    expect(result.messageId).toBe(expectedMessageId);
    expect(result.success).toBe(true);
}

function expectGeneratedSendResult(result: SendResult): void {
    expect(result.to).toBe(testPhone);
    expect(result.jid).toBe(testJid);
    expect(result.messageId).toBeDefined();
    expect(result.messageId!.length).toBeGreaterThan(0);
    expect(result.success).toBe(true);
}

describe('modules/whatsapp/message-sender', () => {
    beforeEach(() => {
        mockSendMessage.mockClear();
        mockRelayMessage.mockClear();
        mockEmit.mockClear();
    });

    test('sendTextMessage returns SendResult', async () => {
        const result = await sendTextMessage(1, { to: testPhone, text: 'Hello' });
        expectSendResult(result);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        expect(mockRelayMessage).toHaveBeenCalledTimes(0);
    });

    test('sendTextMessage quotes a message of the same chat and does not send when it is missing', async () => {
        await sendTextMessage(1, { to: testPhone, text: 'About that', quotedMessageId: 'A1' });
        expect(mockQuotable.mock.calls.at(-1)).toEqual([1, testJid, 'A1']);
        expect((mockSendMessage.mock.calls[0] as unknown[])[2]).toMatchObject({ quoted: { key: { id: 'A1' } } });
        mockSendMessage.mockClear();
        expect(sendTextMessage(1, { to: testPhone, text: 'x', quotedMessageId: 'fora' })).rejects.toThrow('Message not found');
        expect(mockSendMessage).toHaveBeenCalledTimes(0);
    });

    test('sendMediaMessage sends image, voice message and document, and quotes', async () => {
        const base64 = Buffer.from('file').toString('base64');
        await sendMediaMessage(1, { to: testPhone, type: 'image', base64, mimetype: 'image/png', caption: 'Look' });
        await sendMediaMessage(1, { to: testPhone, type: 'audio', base64, mimetype: 'audio/ogg; codecs=opus', voice: true, seconds: 3, caption: 'ignored' });
        const result = await sendMediaMessage(1, { to: testPhone, type: 'document', base64, mimetype: 'text/csv', fileName: 'a.csv', quotedMessageId: 'A1' });
        expectSendResult(result);
        const calls = mockSendMessage.mock.calls as unknown[][];
        expect(calls.map((call) => call[1])).toEqual([
            { image: Buffer.from('file'), mimetype: 'image/png', caption: 'Look' },
            { audio: Buffer.from('file'), mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 },
            { document: Buffer.from('file'), mimetype: 'text/csv', fileName: 'a.csv', caption: undefined },
        ]);
        expect(calls[0]![2]).toBeUndefined();
        expect(calls[2]![2]).toMatchObject({ quoted: { key: { id: 'A1' } } });
        expect(sendMediaMessage(1, { to: testPhone, type: 'image', base64: '%', mimetype: 'image/png' })).rejects.toThrow('Empty file');
    });

    test('sendLinkMessage returns SendResult', async () => {
        const result = await sendLinkMessage(1, {
            to: testPhone,
            text: 'https://github.com/belizariogr/whatsapp-api',
        });
        expectSendResult(result);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
    });

    test('sendLinkButtonMessage uses cta_url native flow button', async () => {
        const result = await sendLinkButtonMessage(1, {
            to: testPhone,
            text: 'Acesse nosso portal:',
            footer: 'Thinksoft ERP',
            buttonText: 'Abrir Portal',
            url: 'https://github.com/belizariogr/whatsapp-api',
        });

        expectGeneratedSendResult(result);
        expect(mockRelayMessage).toHaveBeenCalledTimes(1);
        expect(mockSendMessage).toHaveBeenCalledTimes(0);
        const [, message, options] = mockRelayMessage.mock.calls[0] as RelayMessageArgs;
        const button = message.interactiveMessage?.nativeFlowMessage?.buttons?.[0];
        expect(button?.name).toBe('cta_url');
        expect(JSON.parse(button?.buttonParamsJson ?? '{}')).toMatchObject({
            display_text: 'Abrir Portal',
            url: 'https://github.com/belizariogr/whatsapp-api',
            merchant_url: 'https://github.com/belizariogr/whatsapp-api',
        });
        expect(options.additionalNodes?.some((node) => node.tag === 'biz')).toBe(true);
        expect(options.additionalNodes?.some((node) => node.tag === 'bot')).toBe(true);
        // relayed messages are emitted locally so the message store records them
        expect(mockEmit).toHaveBeenCalledTimes(1);
        const [event, data] = mockEmit.mock.calls[0] as [string, { type: string; messages: Array<{ key: { id: string } }> }];
        expect(event).toBe('messages.upsert');
        expect(data.type).toBe('append');
        expect(data.messages[0]!.key.id).toBe(result.messageId!);
    });

    test('sendBulkMessage handles text type', async () => {
        const results = await sendBulkMessage(1, {
            recipients: [testPhone],
            message: { type: 'text', text: 'Bulk hello' },
        });
        expect(results).toHaveLength(1);
        expectSendResult(results[0]!);
    });

    test('sendBulkMessage handles link type', async () => {
        const results = await sendBulkMessage(1, {
            recipients: [testPhone],
            message: { type: 'link', text: 'https://github.com/belizariogr/whatsapp-api' },
        });
        expect(results).toHaveLength(1);
        expectSendResult(results[0]!);
    });

    test('sendBulkMessage handles image type', async () => {
        const results = await sendBulkMessage(1, {
            recipients: [testPhone],
            message: {
                type: 'image',
                imageUrl: 'https://boagestao.com/_astro/logo.Cbk95yqq.svg',
                caption: 'Bulk image',
            },
        });
        expect(results).toHaveLength(1);
        expectSendResult(results[0]!);
    });

    test('sendBulkMessage handles link_button type', async () => {
        const results = await sendBulkMessage(1, {
            recipients: [testPhone],
            message: {
                type: 'link_button',
                text: 'Clique abaixo',
                buttonText: 'Abrir',
                url: 'https://github.com/belizariogr/whatsapp-api',
            },
        });
        expect(results).toHaveLength(1);
        expectGeneratedSendResult(results[0]!);
    });

    test('sendBulkMessage handles pdf type', async () => {
        const results = await sendBulkMessage(1, {
            recipients: [testPhone],
            message: {
                type: 'pdf',
                pdfUrl: 'https://example.com/document.pdf',
                fileName: 'invoice.pdf',
                caption: 'Your invoice',
            },
        });
        expect(results).toHaveLength(1);
        expectSendResult(results[0]!);
    });

    test('sendImageMessage with imageUrl', async () => {
        const result = await sendImageMessage(1, {
            to: testPhone,
            imageUrl: 'https://boagestao.com/_astro/logo.Cbk95yqq.svg',
            caption: 'Test caption',
        });
        expectSendResult(result);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        const call = mockSendMessage.mock.calls[0] as [string, { image: { url: string }; caption: string }];
        expect(call[1]).toMatchObject({
            image: { url: 'https://boagestao.com/_astro/logo.Cbk95yqq.svg' },
            caption: 'Test caption',
        });
    });

    test('sendImageMessage with imageBase64', async () => {
        const result = await sendImageMessage(1, {
            to: testPhone,
            imageBase64: TEST_IMAGE_BASE64,
        });
        expectSendResult(result);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        const call = mockSendMessage.mock.calls[0] as [string, { image: Buffer }];
        expect(call[1]).toMatchObject({
            image: Buffer.from(TEST_IMAGE_BASE64, 'base64'),
        });
    });

    test('sendPdfMessage with pdfUrl', async () => {
        const result = await sendPdfMessage(1, {
            to: testPhone,
            pdfUrl: 'https://example.com/document.pdf',
            fileName: 'invoice.pdf',
            caption: 'Your invoice',
        });
        expectSendResult(result);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        const call = mockSendMessage.mock.calls[0] as [
            string,
            { document: { url: string }; mimetype: string; fileName: string; caption: string },
        ];
        expect(call[1]).toMatchObject({
            document: { url: 'https://example.com/document.pdf' },
            mimetype: 'application/pdf',
            fileName: 'invoice.pdf',
            caption: 'Your invoice',
        });
    });

    test('sendPdfMessage with pdfBase64 defaults fileName', async () => {
        const result = await sendPdfMessage(1, {
            to: testPhone,
            pdfBase64: TEST_PDF_BASE64,
        });
        expectSendResult(result);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        const call = mockSendMessage.mock.calls[0] as [
            string,
            { document: Buffer; mimetype: string; fileName: string },
        ];
        expect(call[1]).toMatchObject({
            document: Buffer.from(TEST_PDF_BASE64, 'base64'),
            mimetype: 'application/pdf',
            fileName: 'document.pdf',
        });
    });
});
