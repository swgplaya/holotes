// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

//! Validation of rule inputs; persistence and permissions are handled separately.

use crate::identity::Error;
use serde::{Deserialize, Serialize};

const MAX_RULE_CONFIG_BYTES: usize = 1_048_576;
const MAX_RULES: usize = 1_000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyRuleConfig {
    pub schema_version: u8,
    pub exported_at: String,
    pub rules: Vec<LegacyRule>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyRule {
    pub name: String,
    pub priority: i64,
    pub is_active: bool,
    pub direction_filter: String,
    pub match_field: String,
    pub match_type: String,
    pub match_value: String,
    #[serde(default = "legacy_any")]
    pub amount_operator: String,
    #[serde(default)]
    pub amount_value_kopecks: Option<i64>,
    #[serde(default)]
    pub amount_value_to_kopecks: Option<i64>,
    pub pnl_action: String,
    pub pnl_category: serde_json::Value,
    pub cf_action: String,
    pub cf_category: serde_json::Value,
}

/// Candidate labels must be supplied from the canonical Russian catalogue or
/// from the user's saved category name. Ambiguity is never resolved implicitly.
pub fn resolve_legacy_category(name: &str, candidates: &[(i64, String)]) -> Result<i64, Error> {
    let expected = holotes_domain::rules::normalize_legacy_text(name);
    if expected.is_empty() {
        return Err(Error::Invalid);
    }
    let mut matching = candidates
        .iter()
        .filter(|(_, label)| holotes_domain::rules::normalize_legacy_text(label) == expected);
    let first = matching.next().ok_or(Error::RuleCategoryUnknown)?;
    if matching.next().is_some() {
        return Err(Error::RuleCategoryAmbiguous);
    }
    Ok(first.0)
}

/// Prepare unique entries for later transactional preview/confirmation.
/// Caller must validate exported_at, obtain category labels from the canonical
/// catalogue, and bind the result to an authenticated database snapshot.
pub fn prepare_legacy_rules(
    config: &LegacyRuleConfig,
    pnl_categories: &[(i64, String)],
    cf_categories: &[(i64, String)],
) -> Result<(Vec<RuleInput>, usize), Error> {
    let mut fingerprints = std::collections::HashSet::new();
    let mut unique = Vec::new();
    let mut duplicates = 0;
    for rule in &config.rules {
        let fingerprint = rule.fingerprint()?;
        if !fingerprints.insert(fingerprint) {
            duplicates += 1;
            continue;
        }
        let (mut input, pnl_name, cf_name) = rule.prepare()?;
        input.pnl_category_id = pnl_name
            .as_deref()
            .map(|name| resolve_legacy_category(name, pnl_categories))
            .transpose()?;
        input.cf_category_id = cf_name
            .as_deref()
            .map(|name| resolve_legacy_category(name, cf_categories))
            .transpose()?;
        input.validate()?;
        unique.push(input);
    }
    Ok((unique, duplicates))
}

fn legacy_any() -> String {
    "any".to_owned()
}

/// Validate Python's fromisoformat-compatible date/time envelope without
/// interpreting it as an instant. Unicode separators and ISO week dates are
/// accepted; callers retain the original value after trimming.
fn legacy_iso_timestamp(value: &str) -> bool {
    fn number(part: &str) -> Option<u32> {
        (!part.is_empty() && part.bytes().all(|v| v.is_ascii_digit()))
            .then(|| part.parse().ok())
            .flatten()
    }
    fn valid_week(year: u32, week: u32, day: u32) -> bool {
        if !(1..=9999).contains(&year) || !(1..=7).contains(&day) {
            return false;
        }
        let previous = year - 1;
        let jan1 = (365 * previous + previous / 4 - previous / 100 + previous / 400) % 7;
        let leap =
            year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
        let max_week = if jan1 == 3 || (jan1 == 2 && leap) {
            53
        } else {
            52
        };
        (1..=max_week).contains(&week) && !(year == 9999 && week == 52 && day > 5)
    }
    fn time(value: &str, offset: bool) -> bool {
        let (whole, fraction) = match value.split_once(['.', ',']) {
            Some((head, tail)) => (head, Some(tail)),
            None => (value, None),
        };
        if fraction.is_some_and(|v| v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit())) {
            return false;
        }
        let parts: Vec<&str> = if whole.contains(':') {
            whole.split(':').collect()
        } else {
            if !whole.is_ascii() {
                return false;
            }
            match whole.len() {
                2 => vec![&whole[0..2]],
                4 => vec![&whole[0..2], &whole[2..4]],
                6 => vec![&whole[0..2], &whole[2..4], &whole[4..6]],
                _ => return false,
            }
        };
        if parts.is_empty()
            || parts.len() > 3
            || parts.iter().any(|v| v.len() != 2)
            || fraction.is_some() && parts.len() != 3
        {
            return false;
        }
        let Some(hours) = number(parts[0]) else {
            return false;
        };
        let minutes = if parts.len() > 1 {
            let Some(v) = number(parts[1]) else {
                return false;
            };
            v
        } else {
            0
        };
        let seconds = if parts.len() > 2 {
            let Some(v) = number(parts[2]) else {
                return false;
            };
            v
        } else {
            0
        };
        if offset {
            hours * 3600 + minutes * 60 + seconds < 86400
        } else {
            minutes < 60
                && seconds < 60
                && (hours < 24
                    || (hours == 24
                        && minutes == 0
                        && seconds == 0
                        && fraction.is_none_or(|v| v.bytes().all(|b| b == b'0'))))
        }
    }
    // Legacy rule_config._validate_exported_at replaces every Z before parsing.
    let replaced = value.trim().replace('Z', "+00:00");
    let value = replaced.as_str();
    let bytes = value.as_bytes();
    if bytes.len() < 7 || !bytes[..7].is_ascii() {
        return false;
    }
    let Some(year) = number(&value[0..4]) else {
        return false;
    };
    let date_len = if bytes.get(4) == Some(&b'-') && bytes.get(5) == Some(&b'W') {
        if bytes.get(8) == Some(&b'-') { 10 } else { 8 }
    } else if bytes.get(4) == Some(&b'W') {
        if bytes.get(7).is_some_and(u8::is_ascii_digit) {
            8
        } else {
            7
        }
    } else if bytes.get(4) == Some(&b'-') {
        10
    } else {
        8
    };
    if value.len() < date_len || !value.is_char_boundary(date_len) || !bytes[..date_len].is_ascii()
    {
        return false;
    }
    let date = &value[..date_len];
    let valid_date = if date.contains('W') {
        let compact: String = date.chars().filter(|c| *c != '-').collect();
        let Some(week) = compact.get(5..7).and_then(number) else {
            return false;
        };
        let day = if compact.len() == 8 {
            let Some(day) = compact.get(7..8).and_then(number) else {
                return false;
            };
            day
        } else {
            1
        };
        valid_week(year, week, day)
    } else {
        let canonical = if date.len() == 8 {
            format!("{}-{}-{}", &date[0..4], &date[4..6], &date[6..8])
        } else {
            date.to_owned()
        };
        crate::banking::business_date(&canonical).is_some()
    };
    if !valid_date {
        return false;
    }
    if value.len() == date_len {
        return true;
    }
    let remainder = &value[date_len..];
    let Some(separator) = remainder.chars().next() else {
        return false;
    };
    let clock = &remainder[separator.len_utf8()..];
    if clock.is_empty() {
        return false;
    }
    let split = clock.find(['+', '-']);
    let (main, zone) = if let Some(i) = split {
        (&clock[..i], Some(&clock[i + 1..]))
    } else if let Some(main) = clock.strip_suffix('Z') {
        (main, Some("00"))
    } else {
        (clock, None)
    };
    if matches!(date, "9999-12-31" | "99991231" | "9999-W52-5" | "9999W525")
        && main.starts_with("24")
    {
        return false;
    }
    time(main, false) && zone.is_none_or(|v| time(v, true))
}

/// Decode the legacy envelope without resolving category names or authorizing import.
/// Timestamp and semantic validation are required before accepting this value.
pub fn decode_legacy_config(bytes: &[u8]) -> Result<LegacyRuleConfig, Error> {
    if bytes.len() > MAX_RULE_CONFIG_BYTES {
        return Err(Error::Invalid);
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    let parsed: LegacyRuleConfig = serde_json::from_slice(bytes).map_err(|_| Error::Invalid)?;
    if !matches!(parsed.schema_version, 1 | 2)
        || !legacy_iso_timestamp(&parsed.exported_at)
        || parsed.rules.len() > MAX_RULES
    {
        return Err(Error::Invalid);
    }
    Ok(parsed)
}

impl LegacyRule {
    /// Validate the legacy wire vocabulary before resolving names to category IDs.
    pub fn prepare(&self) -> Result<(RuleInput, Option<String>, Option<String>), Error> {
        fn action(value: &str) -> Result<Option<bool>, Error> {
            match value {
                "Включить" => Ok(Some(true)),
                "Исключить" => Ok(Some(false)),
                "Не определено" => Ok(None),
                _ => Err(Error::Invalid),
            }
        }
        fn category(
            value: &serde_json::Value,
            include: Option<bool>,
        ) -> Result<Option<String>, Error> {
            let raw = match value {
                serde_json::Value::Null => None,
                serde_json::Value::String(text) => Some(text.trim()),
                _ => return Err(Error::Invalid),
            };
            if include == Some(true) {
                let name = raw.filter(|v| !v.is_empty()).ok_or(Error::Invalid)?;
                Ok(Some(name.to_owned()))
            } else {
                Ok(None)
            }
        }
        let pnl = action(&self.pnl_action)?;
        let cf = action(&self.cf_action)?;
        let pnl_name = category(&self.pnl_category, pnl)?;
        let cf_name = category(&self.cf_category, cf)?;
        if self.amount_value_kopecks.is_some_and(|v| v < 0)
            || self.amount_value_to_kopecks.is_some_and(|v| v < 0)
        {
            return Err(Error::Invalid);
        }
        let amount = if self.amount_operator == "any" {
            None
        } else {
            self.amount_value_kopecks.map(|v| v.to_string())
        };
        let amount_to = if self.amount_operator == "between" {
            self.amount_value_to_kopecks.map(|v| v.to_string())
        } else {
            None
        };
        let input = RuleInput {
            name: self.name.trim().to_owned(),
            priority: self.priority,
            is_active: self.is_active,
            direction_filter: self.direction_filter.clone(),
            match_field: self.match_field.clone(),
            match_type: self.match_type.clone(),
            match_value: self.match_value.trim().to_owned(),
            amount_operator: self.amount_operator.clone(),
            amount_value_minor: amount,
            amount_value_to_minor: amount_to,
            pnl_include: pnl,
            pnl_category_id: pnl_name.as_ref().map(|_| 1),
            cf_include: cf,
            cf_category_id: cf_name.as_ref().map(|_| 1),
        };
        input.validate()?;
        Ok((input, pnl_name, cf_name))
    }

    /// The legacy fingerprint compares normalized names and categories, not IDs.
    pub fn fingerprint(&self) -> Result<String, Error> {
        let (rule, pnl, cf) = self.prepare()?;
        legacy_fingerprint(&rule, pnl.as_deref(), cf.as_deref())
    }
}

pub fn legacy_fingerprint(
    rule: &RuleInput,
    pnl: Option<&str>,
    cf: Option<&str>,
) -> Result<String, Error> {
    use holotes_domain::rules::normalize_legacy_text as normalize;
    let parts = serde_json::json!([
        normalize(&rule.name),
        rule.priority,
        rule.is_active,
        rule.direction_filter,
        rule.match_field,
        rule.match_type,
        normalize(&rule.match_value),
        rule.amount_operator,
        rule.amount_value_minor,
        rule.amount_value_to_minor,
        rule.pnl_include,
        normalize(pnl.unwrap_or("")),
        rule.cf_include,
        normalize(cf.unwrap_or(""))
    ]);
    serde_json::to_string(&parts).map_err(|_| Error::Invalid)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RuleInput {
    pub name: String,
    pub priority: i64,
    pub is_active: bool,
    pub direction_filter: String,
    pub match_field: String,
    pub match_type: String,
    pub match_value: String,
    pub amount_operator: String,
    pub amount_value_minor: Option<String>,
    pub amount_value_to_minor: Option<String>,
    pub pnl_include: Option<bool>,
    pub pnl_category_id: Option<i64>,
    pub cf_include: Option<bool>,
    pub cf_category_id: Option<i64>,
}

impl RuleInput {
    pub fn validate(&self) -> Result<(), Error> {
        fn valid_text(value: &str, max: usize) -> bool {
            !value.trim().is_empty() && value.chars().count() <= max && !value.contains('\0')
        }
        fn amount(value: &Option<String>) -> Result<Option<i64>, Error> {
            value
                .as_ref()
                .map(|text| {
                    if text.is_empty() || !text.bytes().all(|c| c.is_ascii_digit()) {
                        return Err(Error::Invalid);
                    }
                    text.parse::<i64>().map_err(|_| Error::Invalid)
                })
                .transpose()
        }
        if !valid_text(&self.name, 200)
            || !valid_text(&self.match_value, 1000)
            || !matches!(self.direction_filter.as_str(), "any" | "income" | "expense")
            || !matches!(
                self.match_field.as_str(),
                "all_text"
                    | "counterparty_name"
                    | "counterparty_inn"
                    | "bank_category"
                    | "description"
                    | "payment_purpose"
                    | "mcc"
                    | "tax_code"
            )
            || !matches!(
                self.match_type.as_str(),
                "contains" | "equals" | "starts_with"
            )
            || self.pnl_include.is_none() && self.cf_include.is_none()
            || (self.pnl_include == Some(true)) != self.pnl_category_id.is_some()
            || (self.cf_include == Some(true)) != self.cf_category_id.is_some()
            || self.pnl_category_id.is_some_and(|id| id <= 0)
            || self.cf_category_id.is_some_and(|id| id <= 0)
        {
            return Err(Error::Invalid);
        }
        let lower = amount(&self.amount_value_minor)?;
        let upper = amount(&self.amount_value_to_minor)?;
        let valid_amount = match self.amount_operator.as_str() {
            "any" => lower.is_none() && upper.is_none(),
            "gt" | "gte" | "lt" | "lte" | "eq" => lower.is_some() && upper.is_none(),
            "between" => matches!((lower, upper), (Some(a), Some(b)) if a <= b),
            _ => false,
        };
        if valid_amount {
            Ok(())
        } else {
            Err(Error::Invalid)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        RuleInput, decode_legacy_config, legacy_iso_timestamp, prepare_legacy_rules,
        resolve_legacy_category,
    };

    fn example() -> RuleInput {
        RuleInput {
            name: "Оплата".into(),
            priority: 1,
            is_active: true,
            direction_filter: "any".into(),
            match_field: "description".into(),
            match_type: "contains".into(),
            match_value: "\tпример".into(),
            amount_operator: "any".into(),
            amount_value_minor: None,
            amount_value_to_minor: None,
            pnl_include: Some(false),
            pnl_category_id: None,
            cf_include: None,
            cf_category_id: None,
        }
    }

    #[test]
    fn validates_amount_bounds_and_report_categories() {
        let mut rule = example();
        assert!(rule.validate().is_ok());
        rule.amount_operator = "between".into();
        rule.amount_value_minor = Some("100".into());
        rule.amount_value_to_minor = Some("100".into());
        assert!(rule.validate().is_ok());
        rule.amount_value_to_minor = Some("99".into());
        assert!(rule.validate().is_err());
        rule.amount_value_to_minor = Some("9223372036854775808".into());
        assert!(rule.validate().is_err());
        rule = example();
        rule.pnl_include = Some(true);
        assert!(rule.validate().is_err());
        rule.pnl_category_id = Some(1);
        assert!(rule.validate().is_ok());
        rule.pnl_include = None;
        assert!(rule.validate().is_err());
    }

    #[test]
    fn legacy_envelope_rejects_unknown_fields_and_defaults_v1_amount() {
        let valid = br#"{"schema_version":1,"exported_at":"2026-01-01T00:00:00Z","rules":[{"name":"r","priority":1,"is_active":true,"direction_filter":"any","match_field":"description","match_type":"contains","match_value":"x","pnl_action":"no","pnl_category":null,"cf_action":"no","cf_category":""}]}"#;
        let parsed = decode_legacy_config(valid).unwrap();
        assert_eq!(parsed.rules[0].amount_operator, "any");
        assert!(
            decode_legacy_config(
                br#"{"schema_version":2,"exported_at":"x","rules":[],"extra":true}"#
            )
            .is_err()
        );
        assert!(
            decode_legacy_config(br#"{"schema_version":3,"exported_at":"x","rules":[]}"#).is_err()
        );
        let mut rule = parsed.rules[0].clone();
        rule.pnl_action = "Включить".into();
        rule.pnl_category = serde_json::json!("Выручка");
        rule.cf_action = "Не определено".into();
        let (prepared, pnl_name, cf_name) = rule.prepare().unwrap();
        assert_eq!(prepared.pnl_include, Some(true));
        assert_eq!(pnl_name.as_deref(), Some("Выручка"));
        assert_eq!(cf_name, None);
        let mut duplicate = rule.clone();
        duplicate.name = " R ".into();
        duplicate.match_value = "X".into();
        assert_eq!(
            rule.fingerprint().unwrap(),
            duplicate.fingerprint().unwrap()
        );
        let mut config = parsed.clone();
        config.rules = vec![rule.clone(), duplicate];
        let (resolved, duplicate_count) =
            prepare_legacy_rules(&config, &[(42, "Выручка".into())], &[]).unwrap();
        assert_eq!(duplicate_count, 1);
        assert_eq!(resolved[0].pnl_category_id, Some(42));
        assert!(
            prepare_legacy_rules(
                &config,
                &[(42, "Выручка".into()), (43, "выручка".into())],
                &[]
            )
            .is_err()
        );
        rule.amount_operator = "any".into();
        rule.amount_value_kopecks = Some(42);
        assert_eq!(rule.prepare().unwrap().0.amount_value_minor, None);
        rule.amount_value_kopecks = Some(-1);
        assert!(rule.prepare().is_err());
    }

    #[test]
    fn legacy_config_enforces_rule_count_and_byte_boundaries() {
        let rule = serde_json::json!({"name":"r","priority":1,"is_active":true,"direction_filter":"any","match_field":"description","match_type":"contains","match_value":"x","pnl_action":"no","pnl_category":null,"cf_action":"no","cf_category":null});
        let mut config = serde_json::json!({"schema_version":1,"exported_at":"2026-01-01T00:00:00Z","rules":vec![rule.clone(); 1000]});
        assert!(decode_legacy_config(&serde_json::to_vec(&config).unwrap()).is_ok());
        config["rules"].as_array_mut().unwrap().push(rule);
        assert!(decode_legacy_config(&serde_json::to_vec(&config).unwrap()).is_err());
        let mut exact =
            br#"{"schema_version":1,"exported_at":"2026-01-01T00:00:00Z","rules":[]}"#.to_vec();
        exact.resize(super::MAX_RULE_CONFIG_BYTES, b' ');
        assert!(decode_legacy_config(&exact).is_ok());
        exact.push(b' ');
        assert!(decode_legacy_config(&exact).is_err());
    }

    #[test]
    fn legacy_category_mapping_refuses_unknown_and_ambiguous_names() {
        let candidates = [(1, "Выручка".into()), (2, "Доставка".into())];
        assert_eq!(
            resolve_legacy_category(" выручка ", &candidates).unwrap(),
            1
        );
        assert!(resolve_legacy_category("нет категории", &candidates).is_err());
        let ambiguous = [(1, "Выручка".into()), (3, "выручка".into())];
        assert!(resolve_legacy_category("Выручка", &ambiguous).is_err());
    }

    #[test]
    fn timestamp_examples_match_python_fromisoformat() {
        for value in [
            "2024-01-01",
            "20240101",
            "2024-W01",
            "2024W01",
            "2024-W01-1",
            "2024W011",
            "2024-01-01T12",
            "2024-01-01T12:30",
            "2024-01-01T12:30:59.123456789",
            "2024-01-01T12:30Z",
            "2024-01-01T12+03",
            "2024-01-01T12:30+03:30:25.123",
            "2024-01-01_12:30",
            "2024-01-01Ж12:30",
            "2024-01-01T24:00",
            "2024-01-01T12:30+03:99",
        ] {
            assert!(legacy_iso_timestamp(value), "{value}");
        }
        for value in [
            "",
            "2024-02-30",
            "2024-W54-1",
            "2024-W01-A",
            "2024-01-01T12.5",
            "2024-01-01T12:30.5",
            "2024-01-01T12:30+24:00",
            "2024-01-01T25:00",
        ] {
            assert!(!legacy_iso_timestamp(value), "{value}");
        }
    }

    #[test]
    fn timestamp_differential_python_314() {
        let rows: Vec<(String, bool)> =
            serde_json::from_str(include_str!("../tests/fixtures/legacy_iso_timestamps.json"))
                .unwrap();
        for (value, expected) in rows {
            assert_eq!(legacy_iso_timestamp(&value), expected, "{value}");
        }
    }
}
