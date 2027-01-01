-- SPDX-License-Identifier: AGPL-3.0-only
BEGIN;
CREATE ROLE pilot_reader LOGIN NOINHERIT;
GRANT CONNECT ON DATABASE holotes_dev TO pilot_reader;
GRANT USAGE ON SCHEMA holotes TO pilot_reader;
GRANT SELECT(id,actor_id,session_id,kind,idempotency_key,status,result,parameters,request_id) ON holotes.background_jobs TO pilot_reader;
GRANT SELECT(action,actor_id,request_id) ON holotes.audit_events TO pilot_reader;
GRANT SELECT(id) ON holotes.users, holotes.sessions TO pilot_reader;
GRANT SELECT(actor_id,operation,idempotency_key,result) ON holotes.command_receipts TO pilot_reader;
COMMENT ON DATABASE holotes_dev IS :'marker';
DO $$
DECLARE t text; found_row boolean;
BEGIN
 IF NOT EXISTS (SELECT FROM pg_database d WHERE datname=current_database() AND pg_get_userbyid(datdba)='holotes_bootstrap'
 AND NOT EXISTS (SELECT FROM aclexplode(d.datacl) a WHERE grantee<>datdba AND
 (grantee=0 OR pg_get_userbyid(grantee) NOT IN ('holotes_runtime','holotes_migrator','pilot_reader') OR privilege_type<>'CONNECT' OR is_grantable)))
 OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('holotes_runtime','holotes_migrator','pilot_reader')
 AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit)
 AND has_database_privilege(oid,current_database(),'CONNECT') AND has_schema_privilege(oid,'holotes','USAGE')
 AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=pg_roles.oid))<>3
 OR NOT EXISTS(SELECT FROM pg_namespace WHERE nspname='holotes' AND pg_get_userbyid(nspowner)='holotes_migrator')
 OR has_schema_privilege('pilot_reader','holotes','CREATE') OR has_schema_privilege('holotes_runtime','holotes','CREATE')
 OR NOT EXISTS(SELECT FROM holotes.bank_import_revision WHERE singleton AND import_revision=0)
 THEN RAISE EXCEPTION 'Invalid baseline'; END IF;
 FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='holotes' AND tablename NOT IN ('_sqlx_migrations','system_metadata','categories','bank_import_revision') LOOP
 EXECUTE format('SELECT EXISTS(SELECT FROM holotes.%I)',t) INTO found_row;
 IF found_row THEN RAISE EXCEPTION 'Unexpected seed rows'; END IF;
 END LOOP;
END $$;
SELECT id,report_kind,builtin_code FROM holotes.categories ORDER BY id;
COMMIT;
