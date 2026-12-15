ALTER TABLE telegram_channel_subscriptions
    ADD COLUMN IF NOT EXISTS resource_collection_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS resource_parser_config jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS resource_last_message_id integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS resource_last_scan_at timestamptz,
    ADD COLUMN IF NOT EXISTS resource_last_success_at timestamptz,
    ADD COLUMN IF NOT EXISTS resource_last_error text,
    ADD COLUMN IF NOT EXISTS resource_last_result jsonb,
    ADD COLUMN IF NOT EXISTS resource_source_id uuid REFERENCES resource_sources(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS telegram_channel_subscriptions_resource_idx
    ON telegram_channel_subscriptions (resource_collection_enabled, resource_last_message_id)
    WHERE resource_collection_enabled = true;