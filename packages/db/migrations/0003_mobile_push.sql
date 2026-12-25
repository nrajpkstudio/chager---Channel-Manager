CREATE TABLE mobile_push_tokens (
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid,
  user_id text NOT NULL,
  token text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios','android')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, token),
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members(organization_id, user_id) ON DELETE CASCADE
);
ALTER TABLE mobile_push_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_push_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON mobile_push_tokens
  USING (organization_id = nullif(current_setting('app.current_org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.current_org_id',true),'')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON mobile_push_tokens TO chager_runtime;
