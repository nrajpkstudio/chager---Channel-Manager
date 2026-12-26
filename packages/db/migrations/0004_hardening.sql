CREATE FUNCTION local_today(zone text) RETURNS date LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE zone)::date $$;

-- Backfills below must reach every tenant, so row security is lifted from the owner until the end of this migration.
ALTER TABLE channel_mappings NO FORCE ROW LEVEL SECURITY;
ALTER TABLE reservations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_mappings DISABLE ROW LEVEL SECURITY;
ALTER TABLE reservations DISABLE ROW LEVEL SECURITY;

ALTER TABLE organizations
  ADD COLUMN seat_limit integer CHECK (seat_limit > 0),
  ADD COLUMN billing_updated_at timestamptz,
  ADD CONSTRAINT supported_currency CHECK (default_currency NOT IN ('BHD','IQD','JOD','KWD','LYD','OMR','TND')) NOT VALID;
ALTER TABLE properties
  ADD COLUMN timezone text,
  ADD COLUMN tax_percentage numeric(12,2) CHECK (tax_percentage BETWEEN 0 AND 100),
  ADD COLUMN tourism_fee numeric(12,2) CHECK (tourism_fee >= 0);
ALTER TABLE units ADD COLUMN assigned_housekeeper text;
ALTER TABLE subscriptions ADD COLUMN user_id text;

CREATE TABLE recurring_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('season','maintenance')),
  name text NOT NULL,
  rrule text NOT NULL,
  start_date date NOT NULL,
  nights integer NOT NULL CHECK (nights BETWEEN 1 AND 90),
  unit_id uuid,
  rate_plan_id uuid,
  price numeric(12,2) CHECK (price >= 0),
  min_stay integer NOT NULL DEFAULT 1 CHECK (min_stay >= 1),
  active boolean NOT NULL DEFAULT true,
  materialized_until date,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, unit_id) REFERENCES units(organization_id, id),
  FOREIGN KEY (organization_id, rate_plan_id) REFERENCES rate_plans(organization_id, id),
  CHECK ((kind='season' AND rate_plan_id IS NOT NULL AND price IS NOT NULL) OR (kind='maintenance' AND unit_id IS NOT NULL))
);
ALTER TABLE daily_rate_overrides ADD COLUMN rule_id uuid,
  ADD FOREIGN KEY (organization_id, rule_id) REFERENCES recurring_rules(organization_id, id);

ALTER TABLE reservations
  ALTER COLUMN assigned_unit_id DROP NOT NULL,
  ADD COLUMN hold_expires_at timestamptz,
  ADD COLUMN amount_paid numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN ota_revision bigint,
  ADD COLUMN ota_updated_at timestamptz,
  ADD COLUMN rule_id uuid,
  ADD FOREIGN KEY (organization_id, rule_id) REFERENCES recurring_rules(organization_id, id),
  DROP CONSTRAINT reservations_status_check;
UPDATE reservations SET hold_expires_at=now()+interval '24 hours' WHERE status='hold';
ALTER TABLE reservations
  ADD CONSTRAINT reservations_status_check CHECK (status IN ('hold','confirmed','cancelled','no_show','blocked','overbooked')),
  ADD CONSTRAINT reservations_unit_check CHECK (CASE WHEN status='overbooked' THEN assigned_unit_id IS NULL
    WHEN status IN ('hold','confirmed','blocked') THEN assigned_unit_id IS NOT NULL ELSE true END),
  ADD CONSTRAINT reservations_hold_check CHECK (status<>'hold' OR hold_expires_at IS NOT NULL);
CREATE INDEX overbooked_stays ON reservations(organization_id, unit_type_id) WHERE status='overbooked';
CREATE INDEX expiring_holds ON reservations(organization_id, hold_expires_at) WHERE status='hold';

-- Keep the oldest of any duplicate destination live, so two local rates can never fight over one listing.
UPDATE channel_mappings m SET sync_enabled=false WHERE sync_enabled AND EXISTS (
  SELECT FROM channel_mappings o WHERE o.sync_enabled AND o.channel_connection_id=m.channel_connection_id
    AND o.external_property_id=m.external_property_id AND o.external_room_id=m.external_room_id
    AND o.external_rate_id=m.external_rate_id AND (o.created_at,o.id)<(m.created_at,m.id));
CREATE UNIQUE INDEX one_active_destination
  ON channel_mappings(channel_connection_id, external_property_id, external_room_id, external_rate_id) WHERE sync_enabled;

CREATE TABLE member_properties (
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid,
  user_id text NOT NULL,
  property_id uuid NOT NULL,
  PRIMARY KEY (organization_id, user_id, property_id),
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members(organization_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, property_id) REFERENCES properties(organization_id, id) ON DELETE CASCADE
);
CREATE TABLE member_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','admin','front_desk','revenue_manager','housekeeping','property_owner')),
  properties uuid[] NOT NULL DEFAULT '{}',
  token_hash text NOT NULL UNIQUE,
  otp jsonb,
  invited_by text NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz
);
CREATE UNIQUE INDEX one_open_invite ON member_invites(organization_id, user_id) WHERE accepted_at IS NULL;
CREATE TABLE member_credentials (
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid,
  user_id text NOT NULL UNIQUE,
  salt text NOT NULL,
  hash text NOT NULL,
  otp jsonb NOT NULL,
  PRIMARY KEY (organization_id, user_id),
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members(organization_id, user_id) ON DELETE CASCADE
);

CREATE TABLE ari_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  job_id text NOT NULL,
  unit_type_id uuid NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  channel_connection_id uuid,
  external_room_id text,
  external_rate_id text,
  status text NOT NULL CHECK (status IN ('unmapped','disabled','queued','delivered','failed','quarantined')),
  attempts integer NOT NULL DEFAULT 0,
  http_status integer,
  last_error text,
  resolved_at timestamptz,
  UNIQUE (organization_id, id),
  UNIQUE NULLS NOT DISTINCT (organization_id, job_id, channel_connection_id, external_room_id, external_rate_id),
  FOREIGN KEY (organization_id, unit_type_id) REFERENCES unit_types(organization_id, id),
  FOREIGN KEY (organization_id, channel_connection_id) REFERENCES channel_connections(organization_id, id),
  CHECK (start_date <= end_date)
);
CREATE INDEX open_deliveries ON ari_deliveries(organization_id, status) WHERE resolved_at IS NULL AND status<>'delivered';
ALTER TABLE ari_outbox ADD COLUMN target_delivery uuid,
  ADD FOREIGN KEY (organization_id, target_delivery) REFERENCES ari_deliveries(organization_id, id);

ALTER TABLE sync_audit_logs
  ADD COLUMN correlation_id uuid,
  ADD COLUMN retry_count integer NOT NULL DEFAULT 0,
  ADD COLUMN method text,
  ADD COLUMN path text,
  ADD COLUMN delivery_id uuid;
CREATE INDEX recent_calls ON sync_audit_logs(organization_id, created_at DESC);

CREATE TABLE staff_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  severity text NOT NULL CHECK (severity IN ('high','normal')),
  kind text NOT NULL,
  message text NOT NULL,
  subject text,
  acknowledged_at timestamptz,
  acknowledged_by text
);
CREATE UNIQUE INDEX one_open_alert ON staff_alerts(organization_id, kind, subject) WHERE acknowledged_at IS NULL;

CREATE TABLE drift_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL,
  channel_connection_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('availability','reservation_missing_local','reservation_mismatch','reservation_missing_remote','pull_failed')),
  subject text NOT NULL,
  day date,
  local jsonb,
  remote jsonb,
  FOREIGN KEY (organization_id, channel_connection_id) REFERENCES channel_connections(organization_id, id)
);
CREATE INDEX recent_drift ON drift_reports(organization_id, created_at DESC);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT current_setting('app.current_org_id')::uuid REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  reservation_id uuid NOT NULL,
  session_id text NOT NULL,
  payment_intent text,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  refunded numeric(12,2) NOT NULL DEFAULT 0 CHECK (refunded BETWEEN 0 AND amount),
  currency text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','expired','disputed')),
  UNIQUE (organization_id, session_id),
  FOREIGN KEY (organization_id, reservation_id) REFERENCES reservations(organization_id, id)
);
CREATE INDEX payment_lookup ON payments(organization_id, payment_intent);

ALTER TABLE messages ADD COLUMN claimed_at timestamptz;
ALTER TABLE webhook_inbox ADD COLUMN claimed_at timestamptz;
CREATE INDEX message_history ON messages(organization_id, scheduled_at DESC, id DESC);

ALTER TABLE audit_events
  ADD COLUMN ip text,
  ADD COLUMN user_agent text,
  ADD COLUMN target_id text,
  ADD COLUMN before jsonb,
  ADD COLUMN after jsonb;
CREATE INDEX audit_history ON audit_events(organization_id, created_at, id);
-- Even the owner can only append. Removing a whole organization still cascades, one trigger level down.
CREATE FUNCTION append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND pg_trigger_depth()>1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Audit records are append only' USING ERRCODE='42501';
END $$;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON sync_audit_logs FOR EACH ROW EXECUTE FUNCTION append_only();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['recurring_rules','member_properties','member_invites','member_credentials','ari_deliveries','staff_alerts','drift_reports','payments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_only ON %I USING (organization_id = nullif(current_setting(''app.current_org_id'',true),'''')::uuid) WITH CHECK (organization_id = nullif(current_setting(''app.current_org_id'',true),'''')::uuid)',t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO chager_runtime',t);
    -- Sign-in must find a credential before the tenant is known. Only the function below, run as owner, may do that.
    IF t <> 'member_credentials' THEN EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t); END IF;
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON drift_reports FROM chager_runtime;
CREATE FUNCTION find_credential(login text)
  RETURNS TABLE (organization_id uuid, user_id text, salt text, hash text, otp jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS
  $$ SELECT c.organization_id,c.user_id,c.salt,c.hash,c.otp FROM public.member_credentials c WHERE c.user_id=login $$;
REVOKE ALL ON FUNCTION find_credential(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION find_credential(text) TO chager_runtime;

ALTER TABLE channel_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_mappings FORCE ROW LEVEL SECURITY;
ALTER TABLE reservations FORCE ROW LEVEL SECURITY;
