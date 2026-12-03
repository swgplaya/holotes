// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_application::banking::{parse_statement, sha256};
use serde_json::{Value, json};

#[test]
fn currency_aliases_keep_distinct_legacy_identity() {
    let rows = format!(
        "{HEADER}\n123;Кредит;01.08.2024;1,21;643;fixture\n123;Кредит;01.08.2024;1,21;RUB;fixture\n"
    );
    let parsed = parse_statement(rows.as_bytes());
    assert!(parsed.errors.is_empty());
    assert_eq!(parsed.rows.len(), 2);
    let first = &parsed.rows[0];
    let second = &parsed.rows[1];
    assert_ne!(first.source_hash, second.source_hash);
    assert_eq!(first.signed_amount_kopecks, second.signed_amount_kopecks);
    assert_eq!((&*first.currency, &*second.currency), ("643", "RUB"));
}

const DEMO: &[u8] = include_bytes!("../../../../demo_data/tbank_demo_statement.csv");
const HEADER: &str =
    "Номер счета;Дебет/Кредит;Дата проведения;Сумма в валюте счета;Валюта счета;Назначение платежа";

#[test]
fn legacy_demo_exact_row_oracle() {
    let oracle: Value = serde_json::from_str(include_str!("fixtures/tbank-legacy.json")).unwrap();
    assert_eq!(oracle["file_sha256"], sha256(DEMO));
    let parsed = parse_statement(DEMO);
    assert!(parsed.errors.is_empty(), "{:?}", parsed.errors);
    assert!(parsed.warnings.is_empty());
    assert_eq!(oracle["warnings"], json!([]));
    assert_eq!(parsed.raw_rows, 877);
    assert_eq!(parsed.rows.len(), 877);
    assert_eq!(oracle["received"], 877);
    assert_eq!(
        parsed.rows.first().unwrap().posted_at,
        "2024-08-01T00:00:00"
    );
    assert_eq!(parsed.rows.last().unwrap().posted_at, "2026-07-31T00:00:00");
    let mut positive = 0;
    let mut negative = 0;
    let mut income = 0_i128;
    let mut expense = 0_i128;
    for (row, expected) in parsed.rows.iter().zip(oracle["rows"].as_array().unwrap()) {
        let fields = json!([
            row.source_hash,
            row.account_number,
            row.direction,
            row.bank_operation_type,
            row.bank_category,
            row.bank_operation_kind,
            row.status,
            row.posted_at,
            row.transaction_at,
            row.payment_number,
            row.amount_kopecks,
            row.signed_amount_kopecks,
            row.currency,
            row.description,
            row.payment_purpose,
            row.counterparty_inn,
            row.counterparty_name,
            row.mcc,
            row.tax_code
        ]);
        assert_eq!(expected[0], row.source_hash);
        assert_eq!(
            expected[1],
            sha256(&serde_json::to_vec(&fields).unwrap()),
            "{}",
            row.source_hash
        );
        let signed: i128 = row.signed_amount_kopecks.parse().unwrap();
        if signed > 0 {
            positive += 1;
            income += signed;
        } else if signed < 0 {
            negative += 1;
            expense -= signed;
        }
    }
    assert_eq!(
        (positive, negative, income, expense, income - expense),
        (357, 520, 2_539_614_286, 2_322_281_353, 217_332_933)
    );
}

#[test]
fn strict_format_and_currency_diagnostics() {
    let valid =
        format!("\u{feff}{HEADER}\n4.08e+19;Кредит;29.02.2024;1,005;643;\"а;\"\"б\"\"\nс\"\n");
    let doubled = valid.lines().next().unwrap();
    let rest = &valid[doubled.len() + 1..];
    let parsed = parse_statement(format!("{valid}{rest}").as_bytes());
    assert_eq!(parsed.raw_rows, 2);
    assert_eq!(parsed.rows.len(), 1);
    assert_eq!(parsed.rows[0].signed_amount_kopecks, "101");
    assert_eq!(parsed.rows[0].account_number, "4.08e+19");
    assert_eq!(parsed.rows[0].payment_purpose, "а;\"б\"\nс");
    assert_eq!(
        parsed
            .warnings
            .iter()
            .map(|w| w.code.as_str())
            .collect::<Vec<_>>(),
        ["duplicate_rows", "scientific_account"]
    );
    for (data, error) in [
        ("12;Дебет;01.08.2024;12;;", "currency_missing"),
        ("12;Кредит;01.08.2024;12;840;", "currency_unsupported"),
        ("12;Кредит;01.08.2024;12;ZYZ;", "currency_unsupported"),
        ("12;Кредит;01.08.2024;12;rub;", "currency_unsupported"),
        ("12;Кредит;31.02.2024;12;643;", "posted_date_invalid"),
        ("12;Кредит;01.08.2024;1e3;643;", "amount_invalid"),
        ("12;Кредит;01.08.2024;1;643;\"unclosed", "csv_invalid"),
    ] {
        let result = parse_statement(format!("{HEADER}\n{data}").as_bytes());
        assert_eq!(result.errors[0].code, error);
        assert!(result.rows.is_empty());
    }
    assert_eq!(parse_statement(b"\xff").errors[0].code, "encoding_invalid");
    assert_eq!(
        parse_statement(b"Wrong;Headers\n1;2").errors[0].code,
        "headers_invalid"
    );
}
