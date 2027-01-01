-- SPDX-License-Identifier: AGPL-3.0-only
-- Fresh snapshot for each poll. A missing or inconsistent row fails closed.
BEGIN READ ONLY;
SELECT j.status,
  (SELECT count(*) FROM holotes.audit_events a
   WHERE a.actor_id=j.actor_id AND a.action=:'action'
     AND (j.kind='apply_classification_rules' OR a.request_id=j.request_id))
FROM holotes.background_jobs j
WHERE j.id=:'id' AND j.kind=:'kind' AND j.actor_id=:'actor'
  AND j.session_id=:'session' AND j.idempotency_key=:'key'
  AND (j.status<>'succeeded' OR j.result IS NOT NULL)
  AND (SELECT count(*) FROM holotes.background_jobs)=1
  AND (SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database())=:'marker'
  AND NOT EXISTS (SELECT id FROM holotes.users WHERE id::text=:'other_actor')
  AND EXISTS (SELECT id FROM holotes.sessions WHERE id=:'current_session')
  AND NOT EXISTS (SELECT id FROM holotes.sessions WHERE id::text IN (:'other_session', :'other_current'))
  AND (SELECT count(*) FROM holotes.audit_events WHERE action IN ('rules_applied','bank_cleared'))<=1
  AND (SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank')=
      CASE WHEN j.kind='clear_bank' AND j.status='succeeded' THEN 1 ELSE 0 END
  AND (j.kind<>'clear_bank' OR (
      j.parameters->>'import_revision'=:'revision' AND j.request_id=:'request'
      AND (j.status<>'succeeded' OR EXISTS (
        SELECT result FROM holotes.command_receipts
        WHERE actor_id=j.actor_id AND operation=j.kind AND idempotency_key=j.idempotency_key AND result=j.result))));
COMMIT;
