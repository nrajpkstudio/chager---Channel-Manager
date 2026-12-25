-- Administrative cleanup of an organization must never be a tenant operation.
REVOKE DELETE ON organizations FROM chager_runtime;
ALTER TABLE webhook_inbox ADD COLUMN attempts integer NOT NULL DEFAULT 0, ADD COLUMN retry_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE messages ADD COLUMN attempts integer NOT NULL DEFAULT 0;
CREATE INDEX outbox_jobs ON ari_outbox(organization_id,job_id) WHERE status IN ('processing','queued');
CREATE INDEX pending_messages ON messages(organization_id,scheduled_at) WHERE status='queued';
CREATE INDEX mapping_lookup ON channel_mappings(organization_id,external_property_id,external_room_id);
