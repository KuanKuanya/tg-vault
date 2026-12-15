ALTER TABLE telegram_channel_subscriptions ADD COLUMN IF NOT EXISTS image_min_width INTEGER;
ALTER TABLE telegram_channel_subscriptions ADD COLUMN IF NOT EXISTS image_min_height INTEGER;

DO $$ BEGIN
    ALTER TABLE telegram_channel_subscriptions ADD CONSTRAINT telegram_subscription_image_quality_check
        CHECK ((image_min_width IS NULL AND image_min_height IS NULL)
            OR (image_min_width IS NOT NULL AND image_min_height IS NOT NULL
                AND image_min_width > 0 AND image_min_height > 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
