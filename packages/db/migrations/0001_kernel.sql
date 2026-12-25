CREATE EXTENSION IF NOT EXISTS btree_gist;
DO $$
DECLARE t text;
BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='chager_runtime') THEN
    CREATE ROLE chager_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
 END IF;
 IF EXISTS (SELECT FROM pg_roles WHERE rolname='chager_runtime' AND (rolsuper OR rolbypassrls)) THEN
   RAISE EXCEPTION 'Unsafe runtime role';
 END IF;
 EXECUTE format('GRANT chager_runtime TO %I',current_user);
 GRANT USAGE ON SCHEMA public TO chager_runtime;
 ALTER TABLE organizations ADD CHECK (organization_id=id), ADD CHECK (tax_percentage between 0 and 100 AND tourism_fee>=0);
 FOREACH t IN ARRAY ARRAY['organizations','organization_members','properties','unit_types','units','rate_plans','daily_rate_overrides','reservations','channel_connections','channel_mappings','ari_outbox','webhook_inbox','sync_audit_logs','messages','audit_events','subscriptions'] LOOP
   IF t <> 'organizations' THEN
     EXECUTE format('ALTER TABLE %I ADD FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE',t);
   END IF;
   IF t <> 'daily_rate_overrides' THEN
     EXECUTE format('ALTER TABLE %I ADD UNIQUE (organization_id,id)',t);
   END IF;
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
   EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
   EXECUTE format('CREATE POLICY tenant_only ON %I USING (organization_id = nullif(current_setting(''app.current_org_id'',true),'''')::uuid) WITH CHECK (organization_id = nullif(current_setting(''app.current_org_id'',true),'''')::uuid)',t);
   EXECUTE format('GRANT SELECT, INSERT ON %I TO chager_runtime',t);
   IF t NOT IN ('sync_audit_logs','audit_events') THEN
     EXECUTE format('GRANT UPDATE, DELETE ON %I TO chager_runtime',t);
   END IF;
 END LOOP;
END $$;
ALTER TABLE organization_members ADD CHECK(role IN ('owner','admin','front_desk','revenue_manager','housekeeping','property_owner'));
ALTER TABLE unit_types ADD FOREIGN KEY(organization_id,property_id) REFERENCES properties(organization_id,id), ADD UNIQUE(organization_id,id,property_id);
ALTER TABLE units ADD FOREIGN KEY(organization_id,unit_type_id) REFERENCES unit_types(organization_id,id), ADD UNIQUE(organization_id,id,unit_type_id), ADD CHECK(status IN ('active','maintenance','archived'));
ALTER TABLE rate_plans ADD FOREIGN KEY(organization_id,unit_type_id) REFERENCES unit_types(organization_id,id),
 ADD UNIQUE(organization_id,id,unit_type_id), ADD FOREIGN KEY(organization_id,parent_rate_plan_id,unit_type_id) REFERENCES rate_plans(organization_id,id,unit_type_id),
 ADD CHECK(derivation_type IN ('percentage','fixed_amount')), ADD CHECK(base_price>=0);
CREATE UNIQUE INDEX default_rate ON rate_plans(unit_type_id) WHERE is_default;
ALTER TABLE daily_rate_overrides ADD FOREIGN KEY(organization_id,rate_plan_id) REFERENCES rate_plans(organization_id,id), ADD CHECK(price>=0 AND min_stay>=1 AND max_stay>=min_stay);
ALTER TABLE reservations
 ADD FOREIGN KEY(organization_id,unit_type_id,property_id) REFERENCES unit_types(organization_id,id,property_id),
 ADD FOREIGN KEY(organization_id,assigned_unit_id,unit_type_id) REFERENCES units(organization_id,id,unit_type_id),
 ADD FOREIGN KEY(organization_id,rate_plan_id,unit_type_id) REFERENCES rate_plans(organization_id,id,unit_type_id),
 ADD CHECK(status IN ('hold','confirmed','cancelled','no_show','blocked')),
 ADD CHECK(NOT isempty(stay_range) AND NOT lower_inf(stay_range) AND NOT upper_inf(stay_range)),
 ADD CHECK(adults>0 AND children>=0 AND total_amount>=0),
 ADD CONSTRAINT prevent_double_booking EXCLUDE USING gist (assigned_unit_id WITH =, stay_range WITH &&) WHERE (status IN ('hold','confirmed','blocked'));
ALTER TABLE channel_mappings ADD FOREIGN KEY(organization_id,channel_connection_id) REFERENCES channel_connections(organization_id,id),
 ADD FOREIGN KEY(organization_id,rate_plan_id,unit_type_id) REFERENCES rate_plans(organization_id,id,unit_type_id);
ALTER TABLE messages ADD FOREIGN KEY(organization_id,reservation_id) REFERENCES reservations(organization_id,id);
ALTER TABLE ari_outbox ADD FOREIGN KEY(organization_id,unit_type_id) REFERENCES unit_types(organization_id,id),
 ADD FOREIGN KEY(organization_id,rate_plan_id,unit_type_id) REFERENCES rate_plans(organization_id,id,unit_type_id), ADD CHECK(start_date<=end_date);
ALTER TABLE sync_audit_logs ADD FOREIGN KEY(organization_id,channel_connection_id) REFERENCES channel_connections(organization_id,id);
CREATE INDEX pending_ari ON ari_outbox(organization_id,created_at) WHERE status='pending';
CREATE INDEX incoming ON webhook_inbox(organization_id,created_at) WHERE status='received';
CREATE INDEX booking_lookup ON reservations(organization_id,unit_type_id);
