-- A workspace can now appear while the services run, so they need to list the ones they serve.
-- Only this function, run as owner, may look across tenants, and it returns nothing but IDs.
ALTER TABLE organizations NO FORCE ROW LEVEL SECURITY;
CREATE FUNCTION list_tenants() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS
  $$ SELECT o.id FROM public.organizations o ORDER BY o.created_at $$;
REVOKE ALL ON FUNCTION list_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_tenants() TO chager_runtime;
