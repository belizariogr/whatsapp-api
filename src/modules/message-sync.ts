import {
    BufferJSON,
    isJidBroadcast,
    isJidGroup,
    isJidStatusBroadcast,
    isLidUser,
    isPnUser,
    jidNormalizedUser,
    normalizeMessageContent,
    proto,
    toNumber,
    type BaileysEventMap,
    type Chat,
    type ChatUpdate,
    type Contact,
    type GroupMetadata,
    type LIDMapping,
    type MessageUserReceipt,
    type WAMessage,
    type WAMessageKey,
    type WAMessageUpdate,
    type WASocket,
} from '@whiskeysockets/baileys';
import { nowUnix, sanitizeUnix, sanitizeUnixMs } from '../utils/dates.ts';
import {
    extractHistoryEdit,
    extractMessageDetails,
    extractRevokeTarget,
    messageStatusName,
    type MessageDetails,
} from '../utils/message-content.ts';
import { canonicalJid, toAccountId } from '../utils/phone.ts';
import { historySyncTracker, type HistorySyncTracker } from './history-sync.ts';
import * as store from './message-store.ts';
import { announceConversationChange } from './realtime.ts';
import { runExclusive, runInTenantQueue, TaskDroppedError, type QueueLane } from './tenant-queue.ts';

/**
 * Mirrors Baileys events (history sync, new messages, edits/deletes, receipts, chats, contacts,
 * groups, LID mappings) into the message store of the connected WhatsApp account.
 *
 * Edits and deletions are applied ONLY from the raw protocol messages, which carry the actor's
 * own key together with the content. Baileys' event buffer folds `messages.update` into other
 * events keyed by (chat, id, direction) — without the group participant — so those derived
 * events can pair one member's key with another member's content and are never trusted.
 */

type SyncSocket = Pick<WASocket, 'ev' | 'user' | 'signalRepository' | 'groupMetadata'>;
type JidResolverSocket = Pick<WASocket, 'user' | 'signalRepository'>;
type HistoryTracker = Pick<HistorySyncTracker, 'chunkQueued' | 'chunkStored' | 'reset'>;

const GROUP_ADMIN_CACHE_MS = 5 * 60_000;
const MERGED_EDIT_TYPE = 'unverifiedEdit';

// ---------------------------------------------------------------------------
// Writes run in the per-tenant scheduler (tenant-queue.ts): one at a time, realtime events
// before history chunks; a logout wipe drops pending history and runs after queued events.
// ---------------------------------------------------------------------------

export { runInTenantQueue } from './tenant-queue.ts';

function logError(tenantId: number, label: string, error: unknown): void {
    console.error(`[message-sync] tenant ${tenantId} ${label} failed:`, error);
}

/** Fire-and-forget variant for event handlers: failures are logged. */
export function enqueueTenantTask(
    tenantId: number,
    label: string,
    task: () => Promise<void>,
    lane: QueueLane = 'live',
): Promise<void> {
    return runInTenantQueue(tenantId, task, lane).catch((error) => {
        if (!(error instanceof TaskDroppedError)) logError(tenantId, label, error);
    });
}

/**
 * Logout: removes every stored chat/contact/message and the history progress of the tenant,
 * after the events already queued (pending history chunks are dropped). Rejects when the wipe
 * fails, so the caller can report it and retry.
 */
export async function clearTenantStore(
    tenantId: number,
    tracker: Pick<HistorySyncTracker, 'reset'> = historySyncTracker,
): Promise<void> {
    const [wipe, reset] = await Promise.allSettled([
        runExclusive(tenantId, () => store.deleteTenantData(tenantId)),
        tracker.reset(tenantId),
    ]);
    if (wipe.status === 'rejected') throw wipe.reason;
    if (reset.status === 'rejected') throw reset.reason;
}

// ---------------------------------------------------------------------------
// JID resolution
// ---------------------------------------------------------------------------

export interface KeyIdentity {
    chatJid: string;
    fromMe: boolean;
    senderJid: string | null;
}

export class JidResolver {
    /** LID → phone JID pairs resolved since the last drain (to reconcile stored LID rows). */
    private readonly discovered = new Map<string, string>();
    /** Every LID → phone JID pair learned so far (Baileys does not always persist them). */
    private readonly known = new Map<string, string>();

    constructor(private readonly socket: JidResolverSocket) {}

    /** Canonical JID of the connected number, or null before pairing completes. */
    ownJid(): string | null {
        const id = this.socket.user?.id;
        return id ? canonicalJid(jidNormalizedUser(id)) : null;
    }

    /** Account id (canonical phone digits) of the connected number. */
    account(): string | null {
        return toAccountId(this.socket.user?.id);
    }

    /** Records that `lid` belongs to `pn` (both normalized and canonical). */
    remember(lid: string, pn: string): void {
        if (!isLidUser(lid) || !isPnUser(pn)) return;
        this.discovered.set(lid, pn);
        this.known.set(lid, pn);
    }

    /** Phone JID already learned for a (canonical) LID, if any. */
    knownPhone(jid: string | null): string | null {
        return jid && isLidUser(jid) ? (this.known.get(jid) ?? null) : null;
    }

    drainDiscovered(): Array<[string, string]> {
        const pairs = [...this.discovered];
        this.discovered.clear();
        return pairs;
    }

    /**
     * Canonical JID for storage: phone-number JID when known (so callers can query by phone),
     * falling back to the LID when no mapping exists yet. Any LID ↔ phone pair seen on the way
     * (primary or alternate JID) is remembered for reconciliation.
     */
    async canonical(jid: string | null | undefined, alt?: string | null): Promise<string | null> {
        if (!jid) return null;
        const normalized = jidNormalizedUser(jid);
        if (!normalized) return null;
        const altNormalized = alt ? jidNormalizedUser(alt) : null;

        if (!isLidUser(normalized)) {
            const primary = canonicalJid(normalized);
            if (altNormalized && isLidUser(altNormalized)) this.remember(canonicalJid(altNormalized), primary);
            return primary;
        }

        let pn: string | null = altNormalized && isPnUser(altNormalized) ? altNormalized : null;
        pn ??= this.known.get(canonicalJid(normalized)) ?? null;
        if (!pn) {
            try {
                pn = await this.socket.signalRepository.lidMapping.getPNForLID(normalized);
            } catch {
                pn = null; // mapping unavailable — keep LID
            }
        }
        if (!pn) return canonicalJid(normalized);
        const phoneJid = canonicalJid(jidNormalizedUser(pn));
        this.remember(canonicalJid(normalized), phoneJid);
        return phoneJid;
    }

    /**
     * Chat and author of a message key — the same rules for inserts and for every later
     * mutation. Incoming broadcast-list messages belong to the sender's chat (as in Baileys'
     * getChatId). `participant` is the top-level WebMessageInfo participant, used when the key
     * lacks one (some history payloads).
     */
    async identify(key: WAMessageKey, participant?: string | null): Promise<KeyIdentity | null> {
        if (!key.remoteJid || isJidStatusBroadcast(key.remoteJid)) return null;
        const fromMe = !!key.fromMe;
        const author = key.participant || participant || null;
        const broadcastIn = !fromMe && isJidBroadcast(key.remoteJid);
        const chatJid = broadcastIn
            ? await this.canonical(author, key.participantAlt)
            : await this.canonical(key.remoteJid, key.remoteJidAlt);
        if (!chatJid) return null;

        let senderJid: string | null;
        if (fromMe) senderJid = this.ownJid();
        else if (isJidGroup(chatJid)) senderJid = await this.canonical(author, key.participantAlt);
        else senderJid = chatJid;
        return { chatJid, fromMe, senderJid };
    }
}

/** True for an upsert whose content was replaced by an edit inside Baileys' event buffer. */
function isMergedEdit(msg: WAMessage): boolean {
    if (!msg.message?.editedMessage) return false;
    return !normalizeMessageContent(msg.message)?.protocolMessage;
}

/** Builds the storage record for a message, or null when it has no conversational content. */
export async function buildMessageUpsert(
    msg: WAMessage,
    resolver: JidResolver,
    source: store.MessageSource,
): Promise<store.MessageUpsert | null> {
    const key = msg.key;
    if (!key?.id) return null;

    const details = extractMessageDetails(msg.message);
    if (!details) return null;

    const identity = await resolver.identify(key, msg.participant);
    if (!identity) return null;

    return {
        chatJid: identity.chatJid,
        messageId: key.id,
        fromMe: identity.fromMe,
        senderJid: identity.senderJid,
        pushName: identity.fromMe ? null : msg.pushName ?? null,
        messageType: details.messageType,
        text: details.text,
        mediaType: details.mediaType,
        mimetype: details.mimetype,
        fileName: details.fileName,
        fileLength: details.fileLength,
        quotedMessageId: details.quotedMessageId,
        status: messageStatusName(msg.status),
        timestamp: sanitizeUnix(toNumber(msg.messageTimestamp)),
        source,
        raw: JSON.stringify(msg, BufferJSON.replacer),
    };
}

/**
 * Content of a merged edit that cannot be attributed: kept only as a placeholder, and its raw
 * payload keeps the key and metadata only (the folded-in content is not the author's).
 */
function withheldContent(record: store.MessageUpsert, msg: WAMessage): store.MessageUpsert {
    return {
        ...record,
        messageType: MERGED_EDIT_TYPE,
        text: null,
        mediaType: null,
        mimetype: null,
        fileName: null,
        fileLength: null,
        raw: JSON.stringify(
            { key: msg.key, messageTimestamp: msg.messageTimestamp, participant: msg.participant },
            BufferJSON.replacer,
        ),
    };
}

/** Status order used to fold receipts into a record (same order as the store's ranking). */
const STATUS_ORDER = ['pending', 'sent', 'delivered', 'error', 'read', 'played'];

function strongerStatus(a: string | null, b: string | null): string | null {
    return STATUS_ORDER.indexOf(b ?? '') > STATUS_ORDER.indexOf(a ?? '') ? b : a;
}

function receiptStatus(receipt: MessageUserReceipt): string | null {
    if (receipt.playedTimestamp) return 'played';
    if (receipt.readTimestamp) return 'read';
    if (receipt.receiptTimestamp) return 'delivered';
    return null;
}

/** Group/broadcast mutations need a known actor: an unresolved one is never trusted. */
function hasKnownActor(target: store.MessageTarget): boolean {
    return target.fromMe === true || !isJidGroup(target.chatJid) || target.senderJid !== null;
}

interface ProtocolEdit {
    target: store.MessageTarget;
    details: MessageDetails;
    editedAtMs: number;
    /** Row to insert when the edited message was never stored (attributed to the editor). */
    fallback: store.MessageUpsert;
}

/**
 * Key of a revoked message from this account's side, built from the revoke: same chat as the
 * revoke (as addressed), the original author's direction, and — for an incoming group message —
 * its author as participant (the revoker when they deleted their own message).
 */
function originalKeyRaw(
    revoke: WAMessage,
    revoked: { id: string; participant: string | null },
    fromMe: boolean,
    byOtherAuthor: boolean,
): string {
    const remoteJid = revoke.key.remoteJid ?? undefined;
    const participant =
        remoteJid && isJidGroup(remoteJid) && !fromMe
            ? (byOtherAuthor ? revoked.participant : revoke.key.participant ?? revoke.participant) ?? undefined
            : undefined;
    return JSON.stringify(
        { key: { remoteJid, id: revoked.id, fromMe, participant }, messageTimestamp: revoke.messageTimestamp },
        BufferJSON.replacer,
    );
}

const RECENT_FOLD_CAP = 2000;
/** A history chunk whose messages could not be written is tried this many times in total. */
const HISTORY_CHUNK_ATTEMPTS = 3;
const HISTORY_RETRY_DELAY_MS = 1000;

/** Bounded memory: the oldest entry goes first. */
function remember<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > RECENT_FOLD_CAP) map.delete(map.keys().next().value as string);
}

/** Type of a placeholder whose original was folded into its revoke (takes an unread slot). */
const FOLDED_DELETED_TYPE = 'deleted';

/**
 * An upsert whose content Baileys' buffer replaced with a revoke (`message: null` + REVOKE stub;
 * its key is then the revoke's own key).
 */
function isFoldedRevoke(msg: WAMessage): boolean {
    return !msg.message && msg.messageStubType === proto.WebMessageInfo.StubType.REVOKE;
}

interface ProtocolRevoke {
    target: store.MessageTarget;
    /** Tombstone to insert when the revoked message is not stored yet. */
    tombstone: store.MessageUpsert;
    /** The actor deleted another member's message (group admin): checked before a tombstone. */
    byOtherAuthor: boolean;
    /** Id of the revoke (protocol) message itself. */
    revokeId: string | null;
}

interface PendingReceipt {
    key: WAMessageKey;
    receipt: MessageUserReceipt;
}

const ADMIN_LOOKUP_FAILURE_CACHE_MS = 60_000;
const MAX_PENDING_STATUSES = 5_000;

export class MessageSync {
    private readonly resolver: JidResolver;
    private readonly adminCache = new Map<string, { admins: Set<string>; at: number; ttl: number }>();
    /** Bumped on every participant change, so in-flight admin lookups never repopulate the cache. */
    private readonly adminGeneration = new Map<string, number>();

    constructor(
        private readonly tenantId: number,
        private readonly socket: Pick<SyncSocket, 'user' | 'signalRepository' | 'groupMetadata'>,
        private readonly historySync: HistoryTracker = historySyncTracker,
        /**
         * False once the session this socket belongs to was logged out / invalidated: its late
         * events (Baileys flushes buffered events while closing) must never repopulate the store
         * after the wipe. Events of a socket merely replaced by a reconnect are still stored.
         */
        private readonly isSessionCurrent: () => boolean = () => true,
    ) {
        this.resolver = new JidResolver(socket);
    }

    private scope(): store.StoreScope | null {
        const account = this.resolver.account();
        return account ? { tenantId: this.tenantId, account } : null;
    }

    /** `chats`: chats the task changes; an individual one tells the tenant's browsers (`realtime.ts`). */
    private enqueue(
        label: string,
        task: (scope: store.StoreScope) => Promise<void>,
        chats: (string | null | undefined)[] = [],
    ): Promise<void> {
        if (!this.isSessionCurrent()) return Promise.resolve();
        return enqueueTenantTask(this.tenantId, label, async () => {
            if (!this.isSessionCurrent()) return;
            const scope = this.scope();
            if (!scope) {
                console.warn(`[message-sync] tenant ${this.tenantId} ${label} skipped: account unknown`);
                return;
            }
            await task(scope);
            await this.reconcileDiscoveredLids(scope);
            if (chats.some((jid) => isPnUser(jid ?? undefined) || isLidUser(jid ?? undefined))) {
                announceConversationChange(this.tenantId);
            }
        });
    }

    /** Runs one item; a failure is logged and does not stop the rest of the batch. */
    private async safely(label: string, task: () => Promise<unknown>): Promise<void> {
        try {
            await task();
        } catch (error) {
            logError(this.tenantId, label, error);
        }
    }

    /**
     * Resolves a key and, BEFORE any write, merges rows still stored under a LID that this
     * resolution mapped to a phone JID — so the write always finds its target.
     */
    private async resolveTarget(
        scope: store.StoreScope,
        key: WAMessageKey,
        id = key.id,
        participant?: string | null,
    ): Promise<store.MessageTarget | null> {
        if (!id) return null;
        const identity = await this.resolver.identify(key, participant);
        await this.reconcileDiscoveredLids(scope);
        return identity ? { ...identity, messageId: id } : null;
    }

    /** Revokes whose folded original has not been seen yet (by the revoke's own id). Bounded. */
    private readonly recentRevokes = new Map<string, { chatJid: string; messageId: string; fromMe: boolean }>();
    /** Folded originals whose revoke has not been applied yet (by the revoke's own id). Bounded. */
    private readonly recentFolded = new Map<string, { chatJid: string; timestamp: number }>();

    private takeRecentFolded(revokeId: string | null, chatJid: string): { timestamp: number } | undefined {
        if (!revokeId) return undefined;
        const entry = this.recentFolded.get(revokeId);
        if (!entry || (this.resolver.knownPhone(entry.chatJid) ?? entry.chatJid) !== chatJid) return undefined;
        this.recentFolded.delete(revokeId);
        return entry;
    }

    /**
     * LIDs already merged into their phone JID by this socket's sync. Per socket, like the
     * resolver: after a reconnect a mapping may be learned again while rows were stored under
     * the LID meanwhile, so it is merged again.
     */
    private readonly reconciledLids = new Set<string>();

    /** Merges stored rows of every LID resolved to a phone JID (once per LID and socket). */
    private async reconcileDiscoveredLids(scope: store.StoreScope): Promise<void> {
        for (const [lid, pn] of this.resolver.drainDiscovered()) {
            // statuses remembered under the LID move on every mapping, merged or not
            this.rekeyPendingStatuses(lid, pn);
            const key = `${scope.account}|${lid}`;
            if (this.reconciledLids.has(key)) continue;
            await this.safely('reconcile lid', async () => {
                await store.mergeLidIntoPhoneJid(scope, lid, pn);
                this.reconciledLids.add(key);
            });
        }
    }

    private invalidateAdmins(groupJid: string): void {
        this.adminCache.delete(groupJid);
        this.adminGeneration.set(groupJid, (this.adminGeneration.get(groupJid) ?? 0) + 1);
    }

    private async isGroupAdmin(groupJid: string, actorJid: string | null): Promise<boolean> {
        if (!actorJid) return false;
        const cached = this.adminCache.get(groupJid);
        if (cached && Date.now() - cached.at < cached.ttl) return cached.admins.has(actorJid);

        const generation = this.adminGeneration.get(groupJid) ?? 0;
        let admins: Set<string>;
        let ttl = GROUP_ADMIN_CACHE_MS;
        try {
            const metadata = await this.socket.groupMetadata(groupJid);
            admins = new Set<string>();
            for (const participant of metadata.participants) {
                if (!participant.admin) continue;
                const jid = await this.resolver.canonical(participant.id, participant.phoneNumber);
                if (jid) admins.add(jid);
            }
        } catch {
            // e.g. a group this account left: remember the failure briefly (no admins)
            admins = new Set<string>();
            ttl = ADMIN_LOOKUP_FAILURE_CACHE_MS;
        }
        // roles changed while we were looking: the answer may be stale — deny, do not cache
        if ((this.adminGeneration.get(groupJid) ?? 0) !== generation) return false;
        this.adminCache.set(groupJid, { admins, at: Date.now(), ttl });
        return admins.has(actorJid);
    }

    /** Row describing a target message as seen in a protocol message (attributed to its actor). */
    private actorRow(
        target: store.MessageTarget,
        msg: WAMessage,
        source: store.MessageSource,
        details: MessageDetails | null,
    ): store.MessageUpsert {
        return {
            chatJid: target.chatJid,
            messageId: target.messageId,
            fromMe: target.fromMe === true,
            senderJid: target.senderJid,
            pushName: target.fromMe ? null : msg.pushName ?? null,
            messageType: details?.messageType ?? 'revoked',
            text: details?.text ?? null,
            mediaType: details?.mediaType ?? null,
            mimetype: details?.mimetype ?? null,
            fileName: details?.fileName ?? null,
            fileLength: details?.fileLength ?? null,
            quotedMessageId: details?.quotedMessageId ?? null,
            status: null,
            timestamp: sanitizeUnix(toNumber(msg.messageTimestamp)),
            source,
            raw: JSON.stringify(
                { key: { ...msg.key, id: target.messageId }, messageTimestamp: msg.messageTimestamp },
                BufferJSON.replacer,
            ),
        };
    }

    /** Edits and deletions carried by raw protocol messages, bound to their actor. */
    private async collectProtocolActions(
        scope: store.StoreScope,
        messages: WAMessage[],
        source: store.MessageSource,
    ): Promise<{ edits: ProtocolEdit[]; revokes: ProtocolRevoke[] }> {
        const edits: ProtocolEdit[] = [];
        const revokes: ProtocolRevoke[] = [];
        for (const msg of messages) {
            await this.safely('protocol message', async () => {
                const edit = extractHistoryEdit(msg.message);
                if (edit) {
                    const target = await this.resolveTarget(scope, msg.key, edit.targetMessageId, msg.participant);
                    if (!target || !hasKnownActor(target)) return;
                    const editedAtMs = sanitizeUnixMs(edit.timestampMs ?? toNumber(msg.messageTimestamp) * 1000);
                    edits.push({
                        target,
                        details: edit.details,
                        editedAtMs,
                        fallback: { ...this.actorRow(target, msg, source, edit.details), editedAtMs },
                    });
                    return;
                }
                const revoked = extractRevokeTarget(msg.message);
                if (revoked) {
                    const target = await this.resolveTarget(scope, msg.key, revoked.id, msg.participant);
                    if (!target || !hasKnownActor(target)) return;
                    // a deleted placeholder is not new content: keep it out of the live feed
                    const tombstone = { ...this.actorRow(target, msg, 'history', null), isDeleted: true };
                    // A group admin deleting another member's message (this account included):
                    // the tombstone carries the ORIGINAL message's author and direction, so the
                    // original — e.g. still queued in history — lands on the deleted row.
                    // (the revoked key is written from the actor's side: fromMe = false means
                    // the actor is not the author)
                    const author =
                        isJidGroup(target.chatJid) && revoked.fromMe === false
                            ? await this.resolver.canonical(revoked.participant)
                            : null;
                    let byOtherAuthor = false;
                    if (author) {
                        byOtherAuthor = true;
                        tombstone.fromMe = author === this.resolver.ownJid();
                        tombstone.senderJid = author;
                        tombstone.pushName = null;
                    } else if (target.fromMe && revoked.fromMe === false && !isJidGroup(target.chatJid)) {
                        byOtherAuthor = true;
                        tombstone.fromMe = false;
                        tombstone.senderJid = target.chatJid;
                        tombstone.pushName = null;
                    }
                    // the placeholder keeps the ORIGINAL message's key as this account sees it
                    // (never the revoker's), so mark-read can acknowledge it
                    tombstone.raw = originalKeyRaw(msg, revoked, tombstone.fromMe, byOtherAuthor);
                    revokes.push({ target, tombstone, byOtherAuthor, revokeId: msg.key.id ?? null });
                }
            });
        }
        return { edits, revokes };
    }

    /** Applies an edit; an edited message that was never stored is stored (by its editor). */
    async applyEdit(scope: store.StoreScope, edit: ProtocolEdit): Promise<void> {
        if (await store.updateMessageContent(scope, edit.target, edit.details, edit.editedAtMs)) return;
        const stored = await store.findMessageRef(scope, { ...edit.target, fromMe: null });
        if (!stored) await this.insertWithChat(scope, edit.fallback);
    }

    /**
     * Inserts a row that is not part of a normal message batch (edit fallback, tombstone), making
     * sure its chat exists. Its time is the action's, not the message's, so the chat's activity
     * time is left alone (the original message corrects both when it arrives).
     */
    private async insertWithChat(scope: store.StoreScope, row: store.MessageUpsert): Promise<void> {
        await store.upsertChat(scope, { jid: row.chatJid, isGroup: !!isJidGroup(row.chatJid) });
        await store.insertMessagesIfAbsent(scope, [row]);
    }

    /** Rewrites LIDs resolved later in the same batch in an action's target and row. */
    private applyKnownPhonesToAction(action: { target: store.MessageTarget }, row: store.MessageUpsert): void {
        const chatJid = this.resolver.knownPhone(action.target.chatJid) ?? action.target.chatJid;
        const senderJid = this.resolver.knownPhone(action.target.senderJid) ?? action.target.senderJid;
        action.target = { ...action.target, chatJid, senderJid };
        this.applyKnownPhones(row);
    }

    /**
     * Applies a "delete for everyone" from its author, or from a group admin. A revoke seen
     * before its message leaves a tombstone, so a later copy of the message stays deleted.
     */
    async applyRevoke(scope: store.StoreScope, revoke: ProtocolRevoke): Promise<void> {
        const { target } = revoke;
        if (await store.markMessageDeleted(scope, target)) return;
        const stored = await store.findMessageRef(scope, { ...target, fromMe: null });
        if (!stored) {
            // another member's message: only a group admin (or this account) may delete it
            if (revoke.byOtherAuthor && !target.fromMe && !(await this.isGroupAdmin(target.chatJid, target.senderJid))) {
                return;
            }
            await this.insertWithChat(scope, revoke.tombstone);
            return;
        }
        if (stored.isDeleted || !isJidGroup(target.chatJid)) return;
        // group admins (including this account) may delete messages of other members
        if (await this.isGroupAdmin(target.chatJid, target.senderJid)) {
            await store.markMessageDeleted(scope, { ...target, fromMe: null, senderJid: null });
        }
    }

    /**
     * Folds receipts that Baileys merged into the message (`userReceipt`) into its status.
     * Returns the receipts that must still be applied as events (own read receipts of live
     * incoming messages, which also lower the unread counter).
     */
    private async foldReceipts(
        record: store.MessageUpsert,
        msg: WAMessage,
        source: store.MessageSource,
    ): Promise<PendingReceipt[]> {
        const pending: PendingReceipt[] = [];
        const own = this.resolver.ownJid();
        for (const receipt of msg.userReceipt ?? []) {
            const status = receiptStatus(receipt);
            if (!status) continue;
            const reader = receipt.userJid ? await this.resolver.canonical(receipt.userJid) : null;
            const fromOwnDevice = reader !== null && reader === own;
            if (record.fromMe && !fromOwnDevice) {
                record.status = strongerStatus(record.status, status);
            } else if (!record.fromMe && fromOwnDevice && status !== 'delivered') {
                if (source === 'live') pending.push({ key: msg.key, receipt });
                else record.status = strongerStatus(record.status, 'read');
            }
        }
        return pending;
    }

    /** Rewrites LIDs resolved later in the same batch, so no row is written under a LID. */
    private applyKnownPhones(record: store.MessageUpsert): void {
        record.chatJid = this.resolver.knownPhone(record.chatJid) ?? record.chatJid;
        record.senderJid = this.resolver.knownPhone(record.senderJid) ?? record.senderJid;
    }

    async storeMessages(
        scope: store.StoreScope,
        messages: WAMessage[],
        source: store.MessageSource,
    ): Promise<number> {
        const records: store.MessageUpsert[] = [];
        const placeholders: store.MessageUpsert[] = [];
        const receipts: PendingReceipt[] = [];
        // a history batch may be run again: what it consumes from memory is restored on failure
        const memory = source === 'history' ? this.snapshotMemory() : null;
        // Originals the buffer folded into their revoke: Baileys merges the revoke's update into the
        // buffered original (`message: null`, REVOKE stub, and the REVOKE's own key — only the
        // original's timestamp survives). Trusted only to place a VALIDATED revoke carrying that
        // key (below), never on their own.
        const folded: Array<{ chatJid: string; revokeId: string; timestamp: number }> = [];
        for (const msg of messages) {
            await this.safely('build message', async () => {
                if (isFoldedRevoke(msg)) {
                    const identity = await this.resolver.identify(msg.key, msg.participant);
                    if (identity && msg.key.id) {
                        folded.push({
                            chatJid: identity.chatJid,
                            revokeId: msg.key.id,
                            timestamp: sanitizeUnix(toNumber(msg.messageTimestamp)),
                        });
                    }
                    return;
                }
                const record = await buildMessageUpsert(msg, this.resolver, source);
                if (!record) return;
                receipts.push(...(await this.foldReceipts(record, msg, source)));
                // The buffer replaced the original content with an (unattributable) edit: insert
                // a placeholder only if the message is unknown; never overwrite a stored message.
                // The edit itself is applied from its protocol message below, with author checks.
                if (isMergedEdit(msg)) placeholders.push(withheldContent(record, msg));
                else records.push(record);
            });
        }
        const { edits, revokes } = await this.collectProtocolActions(scope, messages, source);
        // merge LIDs seen above first: rows and remembered statuses move to the phone JID
        await this.reconcileDiscoveredLids(scope);
        const readBeforeStored: string[] = [];
        for (const record of [...records, ...placeholders]) {
            this.applyKnownPhones(record);
            if (this.pendingStatuses.size > 0 && this.takePendingStatus(record)) {
                readBeforeStored.push(record.chatJid);
            }
            if (record.fromMe && this.pendingStatuses.size > 0) {
                // an own-device read remembered before this row existed was the "sender" receipt
                // of our own message (Baileys reports both alike), never an incoming read
                this.pendingStatuses.delete(this.statusKey({ ...record, fromMe: false }));
            }
        }
        for (const edit of edits) this.applyKnownPhonesToAction(edit, edit.fallback);
        for (const revoke of revokes) {
            this.applyKnownPhonesToAction(revoke, revoke.tombstone);
            // its original was folded away by the buffer: the placeholder takes the original's
            // place (time, unread slot) instead of being a slotless tombstone; its key is already
            // the original's (built from the revoke)
            const { tombstone } = revoke;
            const original =
                folded.find(
                    (entry) =>
                        revoke.revokeId !== null &&
                        entry.revokeId === revoke.revokeId &&
                        (this.resolver.knownPhone(entry.chatJid) ?? entry.chatJid) === tombstone.chatJid,
                ) ?? this.takeRecentFolded(revoke.revokeId, tombstone.chatJid);
            if (original) {
                tombstone.messageType = FOLDED_DELETED_TYPE;
                tombstone.timestamp = original.timestamp;
            } else if (revoke.revokeId) {
                // the folded original may come in a later event (Baileys emits its history set
                // and its upserts separately): remember where this revoke's placeholder went
                remember(this.recentRevokes, revoke.revokeId, {
                    chatJid: tombstone.chatJid,
                    messageId: tombstone.messageId,
                    fromMe: tombstone.fromMe,
                });
            }
        }
        // folded originals of a revoke already applied in an earlier event: give that placeholder
        // the original's place; otherwise wait (bounded) for the revoke
        for (const entry of folded) {
            if (revokes.some((revoke) => revoke.revokeId === entry.revokeId)) continue;
            const chatJid = this.resolver.knownPhone(entry.chatJid) ?? entry.chatJid;
            const placed = this.recentRevokes.get(entry.revokeId);
            // the placeholder may have moved to the phone JID since (LID merged meanwhile)
            const placedChat = placed ? (this.resolver.knownPhone(placed.chatJid) ?? placed.chatJid) : null;
            if (placed && placedChat === chatJid) {
                this.recentRevokes.delete(entry.revokeId);
                await this.safely('folded original', () =>
                    store.placeFoldedOriginal(scope, { ...placed, chatJid }, FOLDED_DELETED_TYPE, entry.timestamp),
                );
            } else {
                remember(this.recentFolded, entry.revokeId, { chatJid, timestamp: entry.timestamp });
            }
        }
        // every LID seen above is merged before anything is written
        await this.reconcileDiscoveredLids(scope);

        let stored = 0;
        // a history batch that could not be written is reported to the caller (it retries the chunk)
        let storeFailure: unknown = null;
        const all = [...records, ...placeholders];
        if (all.length > 0) {
            // the chat row must exist; its activity time is derived from the messages that remain
            // after suppression (see message-store purgeSuppressed)
            for (const jid of new Set(all.map((record) => record.chatJid))) {
                await this.safely('upsert chat', () => store.upsertChat(scope, { jid, isGroup: !!isJidGroup(jid) }));
            }

            if (records.length > 0) {
                // a failed batch is logged; the edits, revokes and receipts below still apply
                try {
                    const failed = await store.upsertMessages(scope, records, (record, error) =>
                        logError(this.tenantId, `store message ${record.messageId}`, error),
                    );
                    stored = records.length - failed;
                } catch (error) {
                    logError(this.tenantId, 'store messages', error);
                    storeFailure = error;
                }
            }
            if (placeholders.length > 0) {
                await this.safely('store placeholders', () => store.insertMessagesIfAbsent(scope, placeholders));
            }

            const senders = new Map<string, string>();
            for (const record of all) {
                if (!record.fromMe && record.senderJid && record.pushName) {
                    senders.set(record.senderJid, record.pushName);
                }
            }
            if (senders.size > 0) {
                await this.safely('upsert senders', () =>
                    store.upsertContacts(
                        scope,
                        [...senders].map(([jid, notify]) => ({ jid, notify, fromHistory: source === 'history' })),
                    ),
                );
            }
        }

        // a read remembered before the row existed lowers the counter only once the row is stored
        for (const chatJid of storeFailure ? [] : readBeforeStored) {
            await this.safely('early read', () => store.decrementChatUnread(scope, chatJid, 1));
        }
        for (const edit of edits) {
            await this.safely('apply edit', () => this.applyEdit(scope, edit));
        }
        for (const revoke of revokes) {
            await this.safely('apply revoke', () => this.applyRevoke(scope, revoke));
        }
        // receipts the buffer folded into the message (instead of message-receipt.update)
        for (const { key, receipt } of receipts) {
            await this.safely('embedded receipt', () => this.applyReceipt(scope, { key, receipt }));
        }
        if (storeFailure && source === 'history') {
            // the chunk is run again: give it back what this attempt consumed
            if (memory) this.restoreMemory(memory);
            throw storeFailure;
        }
        return stored;
    }

    /** In-memory state a history attempt consumes (pending statuses, fold correlations). */
    private snapshotMemory() {
        return {
            pendingStatuses: new Map(this.pendingStatuses),
            recentRevokes: new Map(this.recentRevokes),
            recentFolded: new Map(this.recentFolded),
        };
    }

    private restoreMemory(memory: ReturnType<MessageSync['snapshotMemory']>): void {
        for (const [name, saved] of Object.entries(memory) as Array<[keyof typeof memory, Map<string, never>]>) {
            const target = this[name] as Map<string, never>;
            target.clear();
            for (const [key, value] of saved) target.set(key, value);
        }
    }

    /**
     * Stores a chat. Only history snapshots carry an unread baseline (`fromHistory`); live chat
     * events change the counter through `chats.update` deltas.
     */
    async storeChat(scope: store.StoreScope, chat: Chat | ChatUpdate, fromHistory = false): Promise<void> {
        if (!chat.id || isJidStatusBroadcast(chat.id)) return;
        const jid = await this.resolver.canonical(chat.id, chat.pnJid);
        if (!jid) return;
        await this.reconcileDiscoveredLids(scope);
        const lastMessageAt =
            toNumber(chat.conversationTimestamp) ||
            toNumber(chat.lastMsgTimestamp) ||
            chat.lastMessageRecvTimestamp ||
            null;
        await store.upsertChat(scope, {
            jid,
            name: chat.name ?? null,
            isGroup: !!isJidGroup(jid),
            initialUnreadCount: fromHistory && typeof chat.unreadCount === 'number' ? chat.unreadCount : null,
            archived: typeof chat.archived === 'boolean' ? chat.archived : null,
            lastMessageAt: lastMessageAt ? sanitizeUnix(lastMessageAt) : null,
            fromHistory,
        });
    }

    async applyChatUpdate(scope: store.StoreScope, update: ChatUpdate): Promise<void> {
        if (!update.id || isJidStatusBroadcast(update.id)) return;
        // unread deltas are applied below, never as an initial value
        await this.storeChat(scope, { ...update, unreadCount: undefined });
        const jid = await this.resolver.canonical(update.id, update.pnJid);
        if (jid && typeof update.unreadCount === 'number') {
            await store.applyChatUnreadUpdate(scope, jid, update.unreadCount);
        }
    }

    async toContactUpsert(contact: Partial<Contact>): Promise<store.ContactUpsert | null> {
        if (!contact.id) return null;
        const pn = contact.phoneNumber && isPnUser(contact.phoneNumber) ? contact.phoneNumber : null;
        const jid = pn
            ? canonicalJid(jidNormalizedUser(pn))
            : await this.resolver.canonical(contact.id);
        if (!jid) return null;
        const lidRaw = contact.lid ?? (isLidUser(contact.id) ? contact.id : null);
        const lid = lidRaw ? canonicalJid(jidNormalizedUser(lidRaw)) : null;
        if (lid && isPnUser(jid)) this.resolver.remember(lid, jid);
        return {
            jid,
            lid,
            name: contact.name ?? null,
            notify: contact.notify ?? null,
            verifiedName: contact.verifiedName ?? null,
        };
    }

    /** Stores contacts; returns how many could not be stored (each failure is logged). */
    async storeContacts(
        scope: store.StoreScope,
        contacts: Partial<Contact>[],
        fromHistory = false,
    ): Promise<number> {
        const rows: store.ContactUpsert[] = [];
        for (const contact of contacts) {
            await this.safely('build contact', async () => {
                const row = await this.toContactUpsert(contact);
                if (row) rows.push({ ...row, fromHistory });
            });
        }
        for (const row of rows) row.jid = this.resolver.knownPhone(row.jid) ?? row.jid;
        await this.reconcileDiscoveredLids(scope);
        let failed = 0;
        try {
            await store.upsertContacts(scope, rows);
        } catch {
            // isolate the failing row: retry one by one
            for (const row of rows) {
                try {
                    await store.upsertContacts(scope, [row]);
                } catch (error) {
                    failed++;
                    logError(this.tenantId, `store contact ${row.jid}`, error);
                }
            }
        }
        return failed;
    }

    async storeGroup(scope: store.StoreScope, group: Partial<GroupMetadata>): Promise<void> {
        if (!group.id) return;
        this.invalidateAdmins(group.id);
        if (!group.subject) return;
        await store.upsertChat(scope, { jid: group.id, name: group.subject, isGroup: true });
    }

    rememberLidMapping(mapping: LIDMapping): void {
        if (!mapping.lid || !mapping.pn) return;
        this.resolver.remember(
            canonicalJid(jidNormalizedUser(mapping.lid)),
            canonicalJid(jidNormalizedUser(mapping.pn)),
        );
    }

    /** Marks an incoming message read; true when it was unread before (counter must drop). */
    private markIncomingRead(scope: store.StoreScope, target: store.MessageTarget): Promise<boolean> {
        return store.updateMessageStatus(scope, { ...target, fromMe: false }, 'read');
    }

    /**
     * `messages.update` is only trusted for delivery/read status: edit and delete payloads are
     * applied from their raw protocol messages (see the module comment).
     */
    async applyMessageUpdate(scope: store.StoreScope, { key, update }: WAMessageUpdate): Promise<void> {
        const status = messageStatusName(update.status);
        if (!status) return;
        const target = await this.resolveTarget(scope, key);
        if (!target) return;
        if (!target.fromMe && (status === 'read' || status === 'played')) {
            // read on another device of ours (e.g. the phone): one less unread message
            if (await this.markIncomingRead(scope, target)) {
                await store.decrementChatUnread(scope, target.chatJid, 1);
            }
        }
        await this.updateStatusOrRemember(scope, target, status);
    }

    /**
     * Statuses for messages not stored yet (e.g. still waiting in the history lane) are kept in
     * memory and folded into the message when it is stored, instead of being lost.
     */
    private readonly pendingStatuses = new Map<string, string>();

    private statusKey(target: Pick<store.MessageTarget, 'chatJid' | 'messageId' | 'fromMe'>): string {
        return `${target.chatJid}|${target.messageId}|${target.fromMe ? 1 : 0}`;
    }

    private async updateStatusOrRemember(
        scope: store.StoreScope,
        target: store.MessageTarget,
        status: string,
    ): Promise<void> {
        if (await store.updateMessageStatus(scope, target, status)) return;
        if (await store.findMessageRef(scope, target)) return; // stored, status already as strong
        const key = this.statusKey(target);
        const previous = this.pendingStatuses.get(key) ?? null;
        this.pendingStatuses.delete(key); // re-insert: newest last (the cap drops the oldest)
        this.pendingStatuses.set(key, strongerStatus(previous, status) ?? status);
        if (this.pendingStatuses.size > MAX_PENDING_STATUSES) {
            const oldest = this.pendingStatuses.keys().next().value;
            if (oldest !== undefined) this.pendingStatuses.delete(oldest);
        }
    }

    /**
     * Folds a remembered status into a record being stored. Returns true when an incoming
     * message becomes read this way (read on the phone before it was stored): its chat counter,
     * which still includes it, must drop once the message is written.
     */
    /** Pending statuses remembered under a LID chat follow it to its phone JID. */
    private rekeyPendingStatuses(lid: string, pn: string): void {
        const prefix = `${lid}|`;
        for (const [key, status] of [...this.pendingStatuses]) {
            if (!key.startsWith(prefix)) continue;
            this.pendingStatuses.delete(key);
            const moved = `${pn}|${key.slice(prefix.length)}`;
            this.pendingStatuses.set(moved, strongerStatus(this.pendingStatuses.get(moved) ?? null, status) ?? status);
        }
    }

    private takePendingStatus(record: store.MessageUpsert): boolean {
        const key = this.statusKey(record);
        const pending = this.pendingStatuses.get(key);
        if (!pending) return false;
        this.pendingStatuses.delete(key);
        const wasUnread = STATUS_ORDER.indexOf(record.status ?? '') < STATUS_ORDER.indexOf('read');
        record.status = strongerStatus(record.status, pending);
        const isRead = STATUS_ORDER.indexOf(record.status ?? '') >= STATUS_ORDER.indexOf('read');
        return !record.fromMe && wasUnread && isRead;
    }

    /**
     * Group/broadcast receipts. Receipts of other participants move the status of our own
     * message; a read receipt from this account (another device) marks an incoming one read.
     */
    async applyReceipt(
        scope: store.StoreScope,
        { key, receipt }: { key: WAMessageKey; receipt: MessageUserReceipt },
    ): Promise<void> {
        const status = receipt.playedTimestamp
            ? 'played'
            : receipt.readTimestamp
              ? 'read'
              : receipt.receiptTimestamp
                ? 'delivered'
                : null;
        if (!status) return;
        const target = await this.resolveTarget(scope, key);
        if (!target) return;

        const reader = receipt.userJid ? await this.resolver.canonical(receipt.userJid) : null;
        if (reader && reader === this.resolver.ownJid()) {
            if (status !== 'delivered') {
                const incoming = { ...target, fromMe: false, senderJid: null };
                if (await this.markIncomingRead(scope, incoming)) {
                    await store.decrementChatUnread(scope, target.chatJid, 1);
                } else if (
                    !(await store.findMessageRef(scope, incoming)) &&
                    // a "sender" receipt of our own message from another device of ours
                    !(await store.findMessageRef(scope, { ...target, fromMe: true }))
                ) {
                    // not stored yet (history lane): applied, with the counter, when it arrives
                    await this.updateStatusOrRemember(scope, incoming, 'read');
                }
            }
            return;
        }
        await this.updateStatusOrRemember(scope, { ...target, fromMe: true }, status);
    }

    /**
     * "Delete for me" on the phone: the message is removed and its key remembered, so copies that
     * arrive later — e.g. a history chunk processed after this event — are never stored.
     */
    async applyMessagesDelete(
        scope: store.StoreScope,
        payload: BaileysEventMap['messages.delete'],
    ): Promise<void> {
        if ('keys' in payload) {
            for (const key of payload.keys) {
                await this.safely('delete message', async () => {
                    const target = await this.resolveTarget(scope, key);
                    if (target) await store.deleteForMe(scope, target);
                });
            }
            return;
        }
        // not emitted by Baileys 7.3.1 (clearing a chat on the phone is not propagated)
        const jid = await this.resolver.canonical(payload.jid);
        await this.reconcileDiscoveredLids(scope);
        if (jid) await store.clearChat(scope, jid, nowUnix());
    }

    /**
     * Stores a history chunk, running it again (it is idempotent) when its messages could not be
     * written, e.g. the database was briefly unavailable. Returns false when it still failed: the
     * tracker then reports the history as possibly incomplete.
     */
    private async storeHistoryChunkWithRetry(
        scope: store.StoreScope,
        chunk: BaileysEventMap['messaging-history.set'],
    ): Promise<boolean> {
        for (let attempt = 0; ; attempt++) {
            try {
                await this.storeHistoryChunk(scope, chunk);
                return true;
            } catch (error) {
                logError(this.tenantId, `history chunk (attempt ${attempt + 1})`, error);
                if (attempt + 1 >= HISTORY_CHUNK_ATTEMPTS || !this.isSessionCurrent()) return false;
                await new Promise((resolve) => setTimeout(resolve, HISTORY_RETRY_DELAY_MS * (attempt + 1)));
            }
        }
    }

    async storeHistoryChunk(
        scope: store.StoreScope,
        chunk: BaileysEventMap['messaging-history.set'],
    ): Promise<void> {
        for (const mapping of chunk.lidPnMappings ?? []) this.rememberLidMapping(mapping);
        // contacts and chats (unread baselines, names) are part of the chunk: a failure makes the
        // whole chunk run again, like a failed message batch
        let failure: unknown = null;
        try {
            const failedContacts = await this.storeContacts(scope, chunk.contacts, true);
            if (failedContacts > 0) failure = new Error(`${failedContacts} history contact(s) not stored`);
        } catch (error) {
            failure = error;
        }
        for (const chat of chunk.chats) {
            try {
                await this.storeChat(scope, chat, true);
            } catch (error) {
                logError(this.tenantId, 'history chat', error);
                failure ??= error;
            }
        }
        await this.storeMessages(scope, chunk.messages, 'history');
        if (failure) throw failure;
    }

    /** Subscribes to the socket events. */
    attach(ev: SyncSocket['ev']): void {
        ev.on('messaging-history.set', (chunk) => {
            if (!this.isSessionCurrent()) return;
            const info = { syncType: chunk.syncType, progress: chunk.progress };
            const account = this.resolver.account();
            // counted on arrival, before waiting in the queue, so the sync never ends early
            const tracked = account ? this.historySync.chunkQueued(this.tenantId, account, info) : false;
            void enqueueTenantTask(
                this.tenantId,
                'history',
                async () => {
                    let failed = false;
                    try {
                        const scope = this.scope();
                        if (!scope || !this.isSessionCurrent()) return;
                        failed = !(await this.storeHistoryChunkWithRetry(scope, chunk));
                        await this.reconcileDiscoveredLids(scope);
                    } finally {
                        // after a logout the tracker was reset: nothing to record any more
                        if (tracked && this.isSessionCurrent()) {
                            await this.safely('history progress', () =>
                                this.historySync.chunkStored(this.tenantId, info, failed),
                            );
                        }
                    }
                },
                'history',
            );
        });

        ev.on('messages.upsert', ({ messages }) => {
            void this.enqueue('messages.upsert', async (scope) => {
                await this.storeMessages(scope, messages, 'live');
            }, messages.map(({ key }) => key.remoteJid));
        });

        ev.on('messages.update', (updates) => {
            void this.enqueue('messages.update', async (scope) => {
                for (const update of updates) {
                    await this.safely('message update', () => this.applyMessageUpdate(scope, update));
                }
            }, updates.map(({ key }) => key.remoteJid));
        });

        ev.on('message-receipt.update', (receipts) => {
            void this.enqueue('message-receipt.update', async (scope) => {
                for (const receipt of receipts) {
                    await this.safely('receipt', () => this.applyReceipt(scope, receipt));
                }
            }, receipts.map(({ key }) => key.remoteJid));
        });

        ev.on('messages.delete', (payload) => {
            void this.enqueue(
                'messages.delete',
                (scope) => this.applyMessagesDelete(scope, payload),
                'keys' in payload ? payload.keys.map(({ remoteJid }) => remoteJid) : [payload.jid],
            );
        });

        ev.on('chats.upsert', (chats) => {
            void this.enqueue('chats.upsert', async (scope) => {
                for (const chat of chats) {
                    // Baileys' buffer may fold `chats.update` unread deltas into the upsert
                    const hasDelta = typeof chat.unreadCount === 'number' && chat.unreadCount > 0;
                    await this.safely('chat', () =>
                        hasDelta ? this.applyChatUpdate(scope, chat) : this.storeChat(scope, chat),
                    );
                }
            });
        });

        ev.on('chats.update', (updates) => {
            void this.enqueue('chats.update', async (scope) => {
                for (const update of updates) {
                    await this.safely('chat update', () => this.applyChatUpdate(scope, update));
                }
            }, updates.map(({ id }) => id));
        });

        ev.on('chats.delete', (ids) => {
            void this.enqueue('chats.delete', async (scope) => {
                for (const id of ids) {
                    await this.safely('chat delete', async () => {
                        const jid = await this.resolver.canonical(id);
                        await this.reconcileDiscoveredLids(scope);
                        if (jid) await store.clearChat(scope, jid, nowUnix());
                    });
                }
            });
        });

        const onContacts = (contacts: Partial<Contact>[]) => {
            void this.enqueue('contacts', async (scope) => {
                await this.storeContacts(scope, contacts);
            });
        };
        ev.on('contacts.upsert', onContacts);
        ev.on('contacts.update', onContacts);

        const onGroups = (groups: Partial<GroupMetadata>[]) => {
            void this.enqueue('groups', async (scope) => {
                for (const group of groups) await this.safely('group', () => this.storeGroup(scope, group));
            });
        };
        ev.on('groups.upsert', onGroups);
        ev.on('groups.update', onGroups);

        // admin promotions/demotions: never authorize deletes with a stale role
        ev.on('group-participants.update', ({ id }) => {
            this.invalidateAdmins(id);
        });

        ev.on('lid-mapping.update', (mapping) => {
            this.rememberLidMapping(mapping);
            void this.enqueue('lid-mapping', async () => undefined); // reconciles after the task
        });
    }
}

export function registerMessageSync(
    tenantId: number,
    socket: SyncSocket,
    isSessionCurrent: () => boolean = () => true,
): MessageSync {
    const sync = new MessageSync(tenantId, socket, historySyncTracker, isSessionCurrent);
    sync.attach(socket.ev);
    return sync;
}
