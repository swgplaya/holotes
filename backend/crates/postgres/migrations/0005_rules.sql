CREATE TABLE holotes.classification_rules (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
    priority bigint NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    direction_filter text NOT NULL CHECK (direction_filter IN ('any', 'income', 'expense')),
    match_field text NOT NULL CHECK (match_field IN ('all_text', 'counterparty_name', 'counterparty_inn', 'bank_category', 'description', 'payment_purpose', 'mcc', 'tax_code')),
    match_type text NOT NULL CHECK (match_type IN ('contains', 'equals', 'starts_with')),
    match_value text NOT NULL CHECK (char_length(btrim(match_value)) BETWEEN 1 AND 1000),
    amount_operator text NOT NULL DEFAULT 'any' CHECK (amount_operator IN ('any', 'gt', 'gte', 'lt', 'lte', 'eq', 'between')),
    amount_value_minor bigint CHECK (amount_value_minor >= 0),
    amount_value_to_minor bigint CHECK (amount_value_to_minor >= 0),
    pnl_include boolean,
    pnl_category_id bigint,
    pnl_kind text NOT NULL DEFAULT 'pnl' CHECK (pnl_kind = 'pnl'),
    cf_include boolean,
    cf_category_id bigint,
    cf_kind text NOT NULL DEFAULT 'cash_flow' CHECK (cf_kind = 'cash_flow'),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (pnl_include IS NOT NULL OR cf_include IS NOT NULL),
    CHECK ((pnl_include IS TRUE AND pnl_category_id IS NOT NULL) OR (pnl_include IS NOT TRUE AND pnl_category_id IS NULL)),
    CHECK ((cf_include IS TRUE AND cf_category_id IS NOT NULL) OR (cf_include IS NOT TRUE AND cf_category_id IS NULL)),
    CHECK ((amount_operator = 'any' AND amount_value_minor IS NULL AND amount_value_to_minor IS NULL)
        OR (amount_operator = 'between' AND amount_value_minor IS NOT NULL AND amount_value_to_minor IS NOT NULL AND amount_value_to_minor >= amount_value_minor)
        OR (amount_operator NOT IN ('any', 'between') AND amount_value_minor IS NOT NULL AND amount_value_to_minor IS NULL)),
    FOREIGN KEY (pnl_category_id, pnl_kind) REFERENCES holotes.categories(id, report_kind),
    FOREIGN KEY (cf_category_id, cf_kind) REFERENCES holotes.categories(id, report_kind)
);
CREATE INDEX classification_rules_order ON holotes.classification_rules (priority DESC, id ASC) WHERE is_active;

ALTER TABLE holotes.audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE holotes.audit_events ADD CONSTRAINT audit_events_action_check CHECK (action IN (
    'company_initialized', 'login_succeeded', 'login_failed', 'logout', 'session_revoked',
    'user_created', 'role_changed', 'user_activated', 'user_deactivated',
    'password_changed', 'password_reset', 'administrator_recovered', 'locale_changed',
    'bank_import_confirmed', 'bank_original_downloaded', 'bank_batch_deleted',
    'bank_unlinked_deleted', 'bank_cleared', 'classification_changed', 'category_created',
    'rule_created', 'rule_changed', 'rule_deleted', 'rules_applied', 'rules_imported'
));
ALTER TABLE holotes.command_receipts DROP CONSTRAINT command_receipts_operation_check;
ALTER TABLE holotes.command_receipts ADD CONSTRAINT command_receipts_operation_check CHECK
    (operation IN ('confirm_import','delete_batch','delete_unlinked','clear_bank','save_classification','create_category',
                   'create_rule','update_rule','delete_rule','apply_rules','import_rules'));

GRANT SELECT, INSERT, UPDATE, DELETE ON holotes.classification_rules TO holotes_runtime;
UPDATE holotes.system_metadata SET schema_version = 5 WHERE singleton;
