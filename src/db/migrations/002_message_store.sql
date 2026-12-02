-- Migration: 002_message_store
-- Persistent store of chats, contacts and messages (incoming + outgoing), fed by Baileys events,
-- so agents can list conversations and read messages.
-- Every row is scoped by tenant AND by the WhatsApp account (phone digits) that received it,
-- so pairing another number under the same tenant never mixes conversations.
-- Requires MariaDB 10.3+ (SEQUENCE).

-- Feed order (GET /messages?since=): assigned when a message is stored, and re-assigned when a
-- message first delivered by history sync arrives live, so pollers always see it.
CREATE SEQUENCE IF NOT EXISTS whatsapp_feed_seq;

CREATE TABLE IF NOT EXISTS whatsapp_chats (
    tenant_id BIGINT NOT NULL,
    account VARCHAR(32) NOT NULL,
    jid VARCHAR(128) NOT NULL,
    name VARCHAR(255) NULL,
    is_group TINYINT(1) NOT NULL DEFAULT 0,
    unread_count INT NOT NULL DEFAULT 0,
    unread_initialized TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 once the history snapshot or a read set the counter',
    unread_acknowledged INT NOT NULL DEFAULT 0 COMMENT 'unread messages read through the API while others were not stored yet',
    archived TINYINT(1) NOT NULL DEFAULT 0,
    last_message_at BIGINT NULL,
    cleared_at BIGINT NULL COMMENT 'chat deleted on the phone: stored messages up to this unix time were removed',
    history_cleared_at BIGINT NULL COMMENT 'chat deleted on the phone: history copies up to this unix time are dropped',
    name_live TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 once a live event set the name: history no longer overrides it',
    archived_live TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 once a live event set archived: history no longer overrides it',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (tenant_id, account, jid),
    KEY idx_whatsapp_chats_last_message (tenant_id, account, last_message_at),
    CONSTRAINT fk_whatsapp_chats_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS whatsapp_contacts (
    tenant_id BIGINT NOT NULL,
    account VARCHAR(32) NOT NULL,
    jid VARCHAR(128) NOT NULL,
    lid VARCHAR(128) NULL,
    name VARCHAR(255) NULL,
    notify VARCHAR(255) NULL,
    verified_name VARCHAR(255) NULL,
    meta_live TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 once a live event set the names: history no longer overrides them',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (tenant_id, account, jid),
    KEY idx_whatsapp_contacts_lid (tenant_id, account, lid),
    CONSTRAINT fk_whatsapp_contacts_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    tenant_id BIGINT NOT NULL,
    account VARCHAR(32) NOT NULL,
    chat_jid VARCHAR(128) NOT NULL,
    message_id VARCHAR(128) NOT NULL,
    from_me TINYINT(1) NOT NULL DEFAULT 0,
    sender_jid VARCHAR(128) NULL,
    push_name VARCHAR(255) NULL,
    message_type VARCHAR(64) NOT NULL,
    text MEDIUMTEXT NULL,
    media_type VARCHAR(16) NULL,
    mimetype VARCHAR(128) NULL,
    file_name VARCHAR(255) NULL,
    file_length BIGINT NULL,
    quoted_message_id VARCHAR(128) NULL,
    status VARCHAR(16) NULL,
    message_timestamp BIGINT NOT NULL,
    source VARCHAR(8) NOT NULL DEFAULT 'live',
    feed_seq BIGINT NULL,
    is_deleted TINYINT(1) NOT NULL DEFAULT 0,
    edited_at BIGINT NULL COMMENT 'unix milliseconds of the latest applied edit',
    raw MEDIUMTEXT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_whatsapp_message (tenant_id, account, chat_jid, message_id, from_me),
    KEY idx_whatsapp_messages_chat_time (tenant_id, account, chat_jid, message_timestamp, id),
    KEY idx_whatsapp_messages_feed (tenant_id, account, feed_seq),
    KEY idx_whatsapp_messages_message_id (tenant_id, account, message_id),
    KEY idx_whatsapp_messages_sender (tenant_id, account, sender_jid),
    CONSTRAINT fk_whatsapp_messages_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Messages deleted "for me" on the phone: never stored again, whatever arrives later.
CREATE TABLE IF NOT EXISTS whatsapp_deleted_keys (
    tenant_id BIGINT NOT NULL,
    account VARCHAR(32) NOT NULL,
    chat_jid VARCHAR(128) NOT NULL,
    message_id VARCHAR(128) NOT NULL,
    from_me TINYINT(1) NOT NULL,
    unread_released TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 once the message left the chat unread window',
    deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (tenant_id, account, chat_jid, message_id, from_me),
    CONSTRAINT fk_whatsapp_deleted_keys_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
