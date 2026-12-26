-- Channels ask for these before a hotel can be connected.
ALTER TABLE properties
  ADD COLUMN kind text NOT NULL DEFAULT 'hotel' CHECK (kind IN ('hotel','apartment')),
  ADD COLUMN email text,
  ADD COLUMN phone text,
  ADD COLUMN postal_code text,
  ADD COLUMN region text;

-- What has been created at Channex for each local record, and a fingerprint of what was last sent.
CREATE TABLE channex_links (
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('property','room','rate','webhook')),
  local_id uuid NOT NULL,
  remote_id text NOT NULL,
  sent text NOT NULL,
  PRIMARY KEY (organization_id, kind, local_id),
  -- One record at Channex can never belong to two workspaces.
  UNIQUE (kind, remote_id)
);
ALTER TABLE channex_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE channex_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON channex_links
  USING (organization_id = nullif(current_setting('app.current_org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.current_org_id',true),'')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON channex_links TO chager_runtime;

-- One job now carries every room type of a property, so a skipped change is recorded per room type.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO STRICT c FROM pg_constraint
    WHERE conrelid='ari_deliveries'::regclass AND contype='u' AND pg_get_constraintdef(oid) LIKE '%job_id%';
  EXECUTE format('ALTER TABLE ari_deliveries DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE ari_deliveries ADD CONSTRAINT one_delivery_per_destination
  UNIQUE NULLS NOT DISTINCT (organization_id, job_id, unit_type_id, channel_connection_id, external_room_id, external_rate_id);
CREATE INDEX recent_deliveries ON ari_deliveries(organization_id, updated_at DESC);
