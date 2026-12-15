CREATE TABLE holotes.categories (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    report_kind text NOT NULL CHECK (report_kind IN ('pnl', 'cash_flow')),
    builtin_code text,
    custom_name text,
    CHECK ((builtin_code IS NOT NULL) <> (custom_name IS NOT NULL)),
    CHECK (builtin_code IS NULL OR builtin_code ~ '^[a-z][a-z0-9_]{0,63}$'),
    CHECK (custom_name IS NULL OR (char_length(btrim(custom_name)) BETWEEN 1 AND 200)),
    UNIQUE (id, report_kind),
    UNIQUE (report_kind, builtin_code)
);

INSERT INTO holotes.categories (report_kind, builtin_code) VALUES
('pnl', 'revenue'), ('pnl', 'cost_of_goods_sold'),
('pnl', 'product_development_prototypes'), ('pnl', 'logistics'),
('pnl', 'marketing_advertising'), ('pnl', 'payroll_contractors'),
('pnl', 'rent_utilities'), ('pnl', 'bank_fees'), ('pnl', 'taxes'),
('pnl', 'software_subscriptions'), ('pnl', 'other_operating_expenses'),
('pnl', 'other_income'), ('pnl', 'other_expenses'),
('cash_flow', 'operating_inflows'), ('cash_flow', 'supplier_payments'),
('cash_flow', 'operating_product_development'), ('cash_flow', 'logistics'),
('cash_flow', 'marketing_advertising'), ('cash_flow', 'payroll_contractors'),
('cash_flow', 'rent_utilities'), ('cash_flow', 'bank_expenses'),
('cash_flow', 'taxes'), ('cash_flow', 'other_operating_payments'),
('cash_flow', 'investing_activities'), ('cash_flow', 'financing_activities'),
('cash_flow', 'owner_contributions'), ('cash_flow', 'owner_withdrawals'),
('cash_flow', 'internal_transfers');

CREATE TABLE holotes.classifications (
    transaction_id bigint PRIMARY KEY REFERENCES holotes.bank_transactions(id) ON DELETE CASCADE,
    pnl_include boolean,
    pnl_category_id bigint,
    pnl_kind text NOT NULL DEFAULT 'pnl' CHECK (pnl_kind = 'pnl'),
    cf_include boolean,
    cf_category_id bigint,
    cf_kind text NOT NULL DEFAULT 'cash_flow' CHECK (cf_kind = 'cash_flow'),
    comment text NOT NULL DEFAULT '' CHECK (char_length(comment) <= 4000),
    source text CHECK (source IN ('manual', 'rule', 'legacy')),
    status text NOT NULL DEFAULT 'unclassified' CHECK (status IN ('unclassified', 'partial', 'classified')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (pnl_category_id, pnl_kind) REFERENCES holotes.categories(id, report_kind),
    FOREIGN KEY (cf_category_id, cf_kind) REFERENCES holotes.categories(id, report_kind)
);

ALTER TABLE holotes.audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE holotes.audit_events ADD CONSTRAINT audit_events_action_check CHECK (action IN (
    'company_initialized', 'login_succeeded', 'login_failed', 'logout', 'session_revoked',
    'user_created', 'role_changed', 'user_activated', 'user_deactivated',
    'password_changed', 'password_reset', 'administrator_recovered', 'locale_changed',
    'bank_import_confirmed', 'bank_original_downloaded', 'bank_batch_deleted',
    'bank_unlinked_deleted', 'bank_cleared', 'classification_changed', 'category_created'
));
ALTER TABLE holotes.audit_events ADD COLUMN bank_transaction_id bigint;
ALTER TABLE holotes.command_receipts DROP CONSTRAINT command_receipts_operation_check;
ALTER TABLE holotes.command_receipts ADD CONSTRAINT command_receipts_operation_check CHECK
    (operation IN ('confirm_import','delete_batch','delete_unlinked','clear_bank','save_classification','create_category'));

GRANT SELECT, INSERT ON holotes.categories TO holotes_runtime;
GRANT SELECT, INSERT, UPDATE ON holotes.classifications TO holotes_runtime;

UPDATE holotes.system_metadata SET schema_version = 4 WHERE singleton;
