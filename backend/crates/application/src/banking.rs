// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

//! T-Business statement normalization and banking contracts.

use holotes_domain::money::{Currency, MoneyError, bank_magnitude};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fmt::Write};

pub const PARSER_VERSION: i32 = 1;
pub const MAX_FILE_BYTES: usize = 48 * 1024 * 1024;
pub const MAX_ROWS: usize = 100_000;
pub const MAX_FIELD_BYTES: usize = 16 * 1024;
pub const PREVIEW_ROWS: usize = 20;

const ALIASES: &[&[&str]] = &[
    &["Номер счёта", "Номер счета"],
    &["Тип операции (пополнение/списание)", "Дебет/Кредит"],
    &["Тип операции"],
    &["Категория операции"],
    &["Вид операции"],
    &["Статус", "Статус операции"],
    &["Дата проведения"],
    &["Дата транзакции"],
    &["Номер платежа", "Номер документа"],
    &["Сумма в валюте счёта", "Сумма в валюте счета"],
    &["Валюта счёта", "Валюта счета"],
    &["Описание операции"],
    &["Назначение платежа"],
    &["ИНН контрагента"],
    &["Наименование контрагента"],
    &["MCC", "MCC-код", "МСС", "МСС-код"],
    &["КБК", "КБК-код бюджетной классификации"],
];

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Diagnostic {
    pub code: String,
    pub row: usize,
    pub count: usize,
}

impl Diagnostic {
    fn new(code: &str, row: usize, count: usize) -> Self {
        Self {
            code: code.to_owned(),
            row,
            count,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct BankRow {
    pub source_hash: String,
    pub account_number: String,
    pub direction: String,
    pub bank_operation_type: String,
    pub bank_category: String,
    pub bank_operation_kind: String,
    pub status: String,
    pub posted_at: String,
    pub transaction_at: Option<String>,
    pub payment_number: String,
    pub amount_kopecks: String,
    pub signed_amount_kopecks: String,
    pub currency: String,
    pub description: String,
    pub payment_purpose: String,
    pub counterparty_inn: String,
    pub counterparty_name: String,
    pub mcc: String,
    pub tax_code: String,
}

#[derive(Debug, Default, Serialize)]
pub struct ParsedStatement {
    pub raw_rows: usize,
    pub rows: Vec<BankRow>,
    pub warnings: Vec<Diagnostic>,
    pub errors: Vec<Diagnostic>,
}

pub struct PreparedStatement {
    pub original_sha: String,
    pub result_sha: String,
    pub parsed: ParsedStatement,
}

pub fn prepare_statement(bytes: &[u8]) -> Result<PreparedStatement, serde_json::Error> {
    let parsed = parse_statement(bytes);
    let result_sha = sha256(&serde_json::to_vec(&parsed)?);
    Ok(PreparedStatement {
        original_sha: sha256(bytes),
        result_sha,
        parsed,
    })
}

pub fn sha256(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hex, "{byte:02x}").expect("writing to String cannot fail");
    }
    hex
}

fn label(text: &str) -> String {
    text.replace('\u{feff}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .replace('ё', "е")
}

fn decimal_field(input: &str, max_digits: usize) -> Option<u32> {
    if input.is_empty() || input.len() > max_digits || !input.bytes().all(|d| d.is_ascii_digit()) {
        return None;
    }
    input.parse().ok()
}

fn calendar_date(input: &str) -> Option<String> {
    let separator = if input.contains('-') {
        '-'
    } else if input.contains('.') {
        '.'
    } else {
        '/'
    };
    let mut parts = input.split(separator);
    let (a, b, c) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let (year, month, day) = if separator == '-' {
        (a, b, c)
    } else {
        (c, b, a)
    };
    if year.len() != 4 {
        return None;
    }
    let (year, month, day) = (
        decimal_field(year, 4)?,
        decimal_field(month, 2)?,
        decimal_field(day, 2)?,
    );
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + u32::from(leap),
        _ => return None,
    };
    (year > 0 && (1..=days).contains(&day)).then(|| format!("{year:04}-{month:02}-{day:02}"))
}

pub fn business_date(input: &str) -> Option<String> {
    calendar_date(input).filter(|canonical| canonical == input)
}

fn bank_date(input: &str) -> Option<String> {
    let (date, time) = input.split_once([' ', 'T']).unwrap_or((input, "00:00"));
    let date = calendar_date(date)?;
    let mut parts = time.split(':');
    let hour = decimal_field(parts.next()?, 2)?;
    let minute = decimal_field(parts.next()?, 2)?;
    let second = decimal_field(parts.next().unwrap_or("00"), 2)?;
    if parts.next().is_some() || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    Some(format!("{date}T{hour:02}:{minute:02}:{second:02}"))
}

fn sign(value: &str) -> Option<i64> {
    let value = label(value);
    if ["кредит", "пополнение", "поступление", "приход", "credit"]
        .iter()
        .any(|marker| value.contains(marker))
    {
        Some(1)
    } else if ["дебет", "списание", "расход", "debit"]
        .iter()
        .any(|marker| value.contains(marker))
    {
        Some(-1)
    } else {
        None
    }
}

fn scientific(text: &str) -> bool {
    text.rsplit_once(['e', 'E']).is_some_and(|(_, tail)| {
        let digits = tail.strip_prefix(['+', '-']).unwrap_or(tail);
        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}

// csv handles record extraction; this pass rejects its permissive treatment of
// quotes in unquoted fields and trailing data after a closing quote.
fn valid_quoting(bytes: &[u8]) -> bool {
    #[derive(PartialEq)]
    enum Field {
        Start,
        Bare,
        Quoted,
        Closed,
    }
    use Field::*;
    let mut field = Start;
    let mut columns = 1;
    for byte in bytes {
        if field != Quoted {
            if *byte == b';' {
                columns += 1;
                if columns > 128 {
                    return false;
                }
            } else if matches!(*byte, b'\r' | b'\n') {
                columns = 1;
            }
        }
        field = match (field, *byte) {
            (Start | Closed, b'"') => Quoted,
            (Quoted, b'"') => Closed,
            (Quoted, _) => Quoted,
            (_, b';' | b'\r' | b'\n') => Start,
            (Bare, b'"') | (Closed, _) => return false,
            (Start | Bare, _) => Bare,
        };
    }
    field != Quoted
}

fn normalized(values: [&str; 17]) -> Result<BankRow, &'static str> {
    let [
        account,
        direction,
        operation_type,
        category,
        kind,
        status,
        posted,
        transaction,
        payment,
        amount,
        raw_currency,
        description,
        purpose,
        inn,
        name,
        mcc,
        tax,
    ] = values;
    if raw_currency.is_empty() {
        return Err("currency_missing");
    }
    if Currency::from_bank_code(raw_currency).is_none() {
        return Err("currency_unsupported");
    }
    let posted_at = bank_date(posted).ok_or("posted_date_invalid")?;
    let transaction_at = if transaction.is_empty() {
        None
    } else {
        Some(bank_date(transaction).ok_or("transaction_date_invalid")?)
    };
    let amount = bank_magnitude(amount).map_err(|error| match error {
        MoneyError::Overflow => "amount_overflow",
        _ => "amount_invalid",
    })?;
    let signed = amount
        .checked_mul(sign(direction).ok_or("direction_invalid")?)
        .ok_or("amount_overflow")?;
    let magnitude = amount.to_string();
    let source_hash = sha256(
        [
            account,
            payment,
            &posted_at,
            direction,
            &magnitude,
            raw_currency,
            description,
            purpose,
            inn,
            name,
        ]
        .join("\x1f")
        .as_bytes(),
    );
    Ok(BankRow {
        source_hash,
        account_number: account.to_owned(),
        direction: direction.to_owned(),
        bank_operation_type: operation_type.to_owned(),
        bank_category: category.to_owned(),
        bank_operation_kind: kind.to_owned(),
        status: status.to_owned(),
        posted_at,
        transaction_at,
        payment_number: payment.to_owned(),
        amount_kopecks: magnitude,
        signed_amount_kopecks: signed.to_string(),
        currency: raw_currency.to_owned(),
        description: description.to_owned(),
        payment_purpose: purpose.to_owned(),
        counterparty_inn: inn.to_owned(),
        counterparty_name: name.to_owned(),
        mcc: mcc.to_owned(),
        tax_code: tax.to_owned(),
    })
}

pub fn parse_statement(bytes: &[u8]) -> ParsedStatement {
    let rejected = |code| ParsedStatement {
        errors: vec![Diagnostic::new(code, 0, 1)],
        ..ParsedStatement::default()
    };
    if bytes.len() > MAX_FILE_BYTES {
        return rejected("file_too_large");
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    let Ok(source) = std::str::from_utf8(bytes) else {
        return rejected("encoding_invalid");
    };
    if source.contains(['\0', '\x1f']) || !valid_quoting(bytes) {
        return rejected("csv_invalid");
    }
    let mut csv = csv::ReaderBuilder::new().delimiter(b';').from_reader(bytes);
    let Ok(headers) = csv.headers() else {
        return rejected("headers_invalid");
    };
    if headers.len() > 128 || headers.iter().any(|s| s.len() > MAX_FIELD_BYTES) {
        return rejected("headers_invalid");
    }
    let headers: Vec<_> = headers.iter().map(label).collect();
    if headers.iter().collect::<HashSet<_>>().len() != headers.len() {
        return rejected("headers_invalid");
    }
    let columns: [Option<usize>; 17] = std::array::from_fn(|index| {
        ALIASES[index].iter().find_map(|alias| {
            let alias = label(alias);
            headers.iter().position(|header| *header == alias)
        })
    });
    if [1, 6, 9].into_iter().any(|index| columns[index].is_none()) {
        return rejected("headers_invalid");
    }
    let mut result = ParsedStatement::default();
    let mut hashes = HashSet::new();
    let mut duplicates = 0;
    let mut scientific_account = 0;
    let mut scientific_inn = 0;
    for (index, record) in csv.records().enumerate() {
        let row_number = index + 2;
        result.raw_rows += 1;
        if index >= MAX_ROWS {
            result
                .errors
                .push(Diagnostic::new("row_limit", row_number, 1));
            break;
        }
        let item = match record {
            Ok(record) if record.iter().any(|s| s.len() > MAX_FIELD_BYTES) => Err("field_limit"),
            Ok(record) => normalized(columns.map(|index| {
                index
                    .and_then(|index| record.get(index))
                    .unwrap_or_default()
                    .trim()
            })),
            Err(_) => Err("csv_invalid"),
        };
        match item {
            Ok(row) if hashes.insert(row.source_hash.clone()) => {
                scientific_account += usize::from(scientific(&row.account_number));
                scientific_inn += usize::from(scientific(&row.counterparty_inn));
                result.rows.push(row);
            }
            Ok(_) => duplicates += 1,
            Err(code) => {
                result.errors.push(Diagnostic::new(code, row_number, 1));
                if result.errors.len() == 20 {
                    break;
                }
            }
        }
    }
    if result.raw_rows == 0 {
        return rejected("statement_empty");
    }
    for (code, count) in [
        ("duplicate_rows", duplicates),
        ("scientific_account", scientific_account),
        ("scientific_inn", scientific_inn),
    ] {
        if count > 0 {
            result.warnings.push(Diagnostic::new(code, 0, count));
        }
    }
    result
        .rows
        .sort_by(|a, b| (&a.posted_at, &a.payment_number).cmp(&(&b.posted_at, &b.payment_number)));
    result
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BackgroundJobKind {
    ApplyClassificationRules,
    ClearBank,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClearBankParametersV1 {
    pub import_revision: String,
}
