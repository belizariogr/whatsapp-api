-- Migration: 003_history_sync
-- Progress of the message history sync sent by the phone after pairing (shown in GET /status).

CREATE TABLE IF NOT EXISTS whatsapp_history_sync (
    tenant_id BIGINT PRIMARY KEY,
    account VARCHAR(32) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'syncing',
    progress TINYINT NULL,
    started_at BIGINT NOT NULL,
    last_activity_at BIGINT NOT NULL,
    completed_at BIGINT NULL,
    failed_chunks INT NOT NULL DEFAULT 0 COMMENT 'chunks that could not be stored (history may be incomplete)',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_whatsapp_history_sync_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
