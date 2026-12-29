-- Migration: 004_message_changes
-- When each message last changed (stored, edited, deleted), see GET /chats/changes.

ALTER TABLE whatsapp_messages
    ADD COLUMN IF NOT EXISTS changed_at BIGINT NULL COMMENT 'unix milliseconds of the last content change, NULL until assigned after the write',
    ADD KEY IF NOT EXISTS idx_whatsapp_messages_changed (tenant_id, account, changed_at, id);

UPDATE whatsapp_messages SET updated_at = updated_at, changed_at = UNIX_TIMESTAMP(updated_at) * 1000
WHERE changed_at IS NULL;
