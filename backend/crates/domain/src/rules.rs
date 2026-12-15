// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

//! Pure predicates shared by manual and automatic classification scenarios.

/// Mirrors Python's replace-then-whitespace-collapse-then-casefold ordering.
pub fn normalize_legacy_text(text: &str) -> String {
    let replaced = text.replace('ё', "е");
    let collapsed = replaced
        .split(|c: char| c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    caseless::default_case_fold_str(&collapsed)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TextComparison {
    Contains,
    Equals,
    StartsWith,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MatchField {
    AllText,
    CounterpartyName,
    CounterpartyInn,
    BankCategory,
    Description,
    PaymentPurpose,
    Mcc,
    TaxCode,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DirectionFilter {
    Any,
    Income,
    Expense,
}

/// A borrowed view of the exact source fields relevant to legacy matching.
#[derive(Clone, Copy, Debug)]
pub struct TransactionText<'a> {
    pub direction: &'a str,
    pub counterparty_name: &'a str,
    pub counterparty_inn: &'a str,
    pub bank_category: &'a str,
    pub description: &'a str,
    pub payment_purpose: &'a str,
    pub mcc: &'a str,
    pub tax_code: &'a str,
    pub amount_minor: i64,
}

#[derive(Clone, Copy, Debug)]
pub struct MatchConditions<'a> {
    pub direction: DirectionFilter,
    pub field: MatchField,
    pub comparison: TextComparison,
    pub expected: &'a str,
    pub amount: AmountCondition,
}

impl MatchConditions<'_> {
    pub fn matches(self, transaction: &TransactionText<'_>) -> bool {
        self.matches_prepared(transaction, &normalize_legacy_text(self.expected))
    }

    pub fn matches_prepared(self, transaction: &TransactionText<'_>, expected: &str) -> bool {
        if !self.amount.matches(transaction.amount_minor) {
            return false;
        }
        if self.direction != DirectionFilter::Any {
            let direction = normalize_legacy_text(transaction.direction);
            let income = ["кредит", "пополнение", "поступление", "приход", "credit"]
                .iter()
                .any(|marker| direction.contains(marker));
            if matches!(self.direction, DirectionFilter::Income) != income {
                return false;
            }
        }
        let actual = match self.field {
            MatchField::AllText => [
                transaction.counterparty_name,
                transaction.counterparty_inn,
                transaction.bank_category,
                transaction.description,
                transaction.payment_purpose,
                transaction.mcc,
                transaction.tax_code,
            ]
            .join(" "),
            MatchField::CounterpartyName => transaction.counterparty_name.to_owned(),
            MatchField::CounterpartyInn => transaction.counterparty_inn.to_owned(),
            MatchField::BankCategory => transaction.bank_category.to_owned(),
            MatchField::Description => transaction.description.to_owned(),
            MatchField::PaymentPurpose => transaction.payment_purpose.to_owned(),
            MatchField::Mcc => transaction.mcc.to_owned(),
            MatchField::TaxCode => transaction.tax_code.to_owned(),
        };
        self.comparison.matches_prepared(&actual, expected)
    }
}

impl TextComparison {
    pub fn matches(self, actual: &str, expected: &str) -> bool {
        let expected = normalize_legacy_text(expected);
        self.matches_prepared(actual, &expected)
    }

    fn matches_prepared(self, actual: &str, expected: &str) -> bool {
        if expected.is_empty() {
            return false;
        }
        let actual = normalize_legacy_text(actual);
        match self {
            Self::Contains => actual.contains(expected),
            Self::Equals => actual == expected,
            Self::StartsWith => actual.starts_with(expected),
        }
    }
}

/// Legacy amount comparisons use the absolute transaction amount in kopecks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AmountCondition {
    Any,
    GreaterThan(u64),
    AtLeast(u64),
    LessThan(u64),
    AtMost(u64),
    Equal(u64),
    Between { lower: u64, upper: u64 },
}

impl AmountCondition {
    pub const fn matches(self, amount: i64) -> bool {
        let value = amount.unsigned_abs();
        match self {
            Self::Any => true,
            Self::GreaterThan(bound) => value > bound,
            Self::AtLeast(bound) => value >= bound,
            Self::LessThan(bound) => value < bound,
            Self::AtMost(bound) => value <= bound,
            Self::Equal(bound) => value == bound,
            Self::Between { lower, upper } => value >= lower && value <= upper,
        }
    }
}

/// First active match, ordered exactly as the legacy repository orders SQL rows.
pub fn first_match<T>(
    rules: &[T],
    eligible: impl Fn(&T) -> bool,
    order: impl Fn(&T) -> (i64, i64),
) -> Option<&T> {
    rules.iter().filter(|rule| eligible(rule)).min_by(|a, b| {
        let (priority_a, id_a) = order(a);
        let (priority_b, id_b) = order(b);
        priority_b.cmp(&priority_a).then(id_a.cmp(&id_b))
    })
}

#[cfg(test)]
mod tests {
    use super::{
        AmountCondition, DirectionFilter, MatchConditions, MatchField, TextComparison,
        TransactionText, first_match, normalize_legacy_text,
    };

    #[test]
    fn amount_comparisons_are_absolute_and_inclusive_at_bounds() {
        let between = AmountCondition::Between {
            lower: 100,
            upper: 200,
        };
        assert!(between.matches(-100));
        assert!(between.matches(200));
        assert!(!between.matches(-201));
        assert!(AmountCondition::Equal(i64::MIN.unsigned_abs()).matches(i64::MIN));
        assert!(!AmountCondition::GreaterThan(100).matches(-100));
        assert!(AmountCondition::AtMost(0).matches(0));
    }

    #[test]
    fn active_first_match_uses_priority_then_smallest_id() {
        let rules = [(4, 20, true), (4, 10, true), (9, 1, false), (2, 1, true)];
        assert_eq!(
            first_match(&rules, |r| r.2, |r| (r.0, r.1)),
            Some(&(4, 10, true))
        );
        assert_eq!(first_match(&rules, |_| false, |r| (r.0, r.1)), None);
    }

    #[test]
    fn text_normalization_keeps_legacy_order_and_unicode_casefold() {
        assert_eq!(caseless::UNICODE_VERSION, (16, 0, 0));
        assert_eq!(normalize_legacy_text("  ёж\t STRAẞE  "), "еж strasse");
        assert_eq!(normalize_legacy_text("ЁЖ"), "ёж");
        assert_eq!(normalize_legacy_text("one\u{1c}two"), "one two");
        assert!(TextComparison::Contains.matches("  СтроИТЕЛЬ   STRAẞE", "straße"));
        assert!(TextComparison::Equals.matches(" hello\nWORLD ", "HELLO world"));
        assert!(TextComparison::StartsWith.matches("Счёт и договор", "счёт"));
        assert!(!TextComparison::StartsWith.matches("Счёт и договор", "СЧЁТ"));
        assert!(!TextComparison::Contains.matches("anything", "  "));
    }

    #[test]
    fn fields_direction_and_amount_must_all_match() {
        let transaction = TransactionText {
            direction: "Кредит",
            counterparty_name: "Клиент",
            counterparty_inn: "123",
            bank_category: "Продажи",
            description: "Заказ",
            payment_purpose: "Оплата товара",
            mcc: "5411",
            tax_code: "987",
            amount_minor: 150,
        };
        for (field, expected) in [
            (MatchField::AllText, "клиент 123 продажи"),
            (MatchField::CounterpartyName, "клиент"),
            (MatchField::CounterpartyInn, "123"),
            (MatchField::BankCategory, "продажи"),
            (MatchField::Description, "заказ"),
            (MatchField::PaymentPurpose, "оплата товара"),
            (MatchField::Mcc, "5411"),
            (MatchField::TaxCode, "987"),
        ] {
            let rule = MatchConditions {
                direction: DirectionFilter::Income,
                field,
                comparison: TextComparison::Contains,
                expected,
                amount: AmountCondition::Between {
                    lower: 100,
                    upper: 150,
                },
            };
            assert!(rule.matches(&transaction), "{field:?}");
            for direction in [
                DirectionFilter::Any,
                DirectionFilter::Income,
                DirectionFilter::Expense,
            ] {
                for comparison in [
                    TextComparison::Contains,
                    TextComparison::Equals,
                    TextComparison::StartsWith,
                ] {
                    let candidate = MatchConditions {
                        direction,
                        comparison,
                        ..rule
                    };
                    assert_eq!(
                        candidate.matches(&transaction),
                        candidate.matches_prepared(&transaction, &normalize_legacy_text(expected))
                    );
                }
            }
            assert!(
                !MatchConditions {
                    direction: DirectionFilter::Expense,
                    ..rule
                }
                .matches(&transaction)
            );
            assert!(
                !MatchConditions {
                    amount: AmountCondition::GreaterThan(150),
                    ..rule
                }
                .matches(&transaction)
            );
        }
    }
}
