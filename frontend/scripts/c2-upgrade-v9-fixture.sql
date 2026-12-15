-- SPDX-License-Identifier: AGPL-3.0-only
-- SPDX-FileCopyrightText: 2026 swgplaya
-- Synthetic v9 fixture: same fixed IDs and entities as C2-R04-02.
BEGIN;
INSERT INTO holotes.audit_events(action) VALUES ('login_failed');
INSERT INTO holotes.company_settings(name,time_zone) VALUES ('Synthetic upgrade fixture','Europe/Moscow');
INSERT INTO holotes.users(id,login,password_hash,role) VALUES ('10000000-0000-4000-8000-000000000001','migration-session-fixture','synthetic-hash','viewer');
INSERT INTO holotes.sessions(id,user_id,token_hash,created_at,last_seen_at,expires_at,revoked_at,revocation_reason) VALUES
 ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001',decode(repeat('11',32),'hex'),'2024-01-01','2024-01-01','2099-01-01','2024-01-02','security'),
 ('10000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',decode(repeat('22',32),'hex'),'2024-01-01','2024-01-01','2099-01-01',NULL,NULL);
INSERT INTO holotes.original_files(sha256,size,content) VALUES (repeat('a',64),1,decode('aa','hex'));
INSERT INTO holotes.import_previews(id,actor_id,original_sha,filename,parser_version,result_sha,valid,created_at,expires_at) VALUES ('10000000-0000-4000-8000-000000000004','10000000-0000-4000-8000-000000000001',repeat('a',64),'migration.csv',1,repeat('b',64),true,'2024-01-01','2099-01-01');
INSERT INTO holotes.import_batches(id,preview_id,received,inserted,warnings) VALUES ('10000000-0000-4000-8000-000000000005','10000000-0000-4000-8000-000000000004',1,1,'[]');
INSERT INTO holotes.bank_transactions(id,source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) OVERRIDING SYSTEM VALUE VALUES (42001,repeat('c',64),'2024-01-01','RUB',12345,-12345,'{}');
INSERT INTO holotes.import_batch_operations(batch_id,transaction_id) VALUES ('10000000-0000-4000-8000-000000000005',42001);
INSERT INTO holotes.background_jobs(id,kind,actor_id,session_id,security_version,idempotency_key,request_hash,parameter_version,parameters,status,lease_token,lease_until,deadline_at) VALUES ('10000000-0000-4000-8000-000000000006','apply_classification_rules','10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002',1,'10000000-0000-4000-8000-000000000007',repeat('a',64),1,'{}','running','10000000-0000-4000-8000-000000000008','2099-01-01','2099-01-01');
INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ('10000000-0000-4000-8000-000000000001','confirm_import','10000000-0000-4000-8000-000000000009',repeat('d',64),jsonb_build_object('batch_id','10000000-0000-4000-8000-000000000005'));
INSERT INTO holotes.audit_events(id,action,actor_id,bank_batch_id,request_id) OVERRIDING SYSTEM VALUE VALUES (42002,'bank_import_confirmed','10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000005','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
COMMIT;
