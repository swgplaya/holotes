// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

//! Exact monetary facts and checked accumulation.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Currency {
    Rub,
}

impl Currency {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Rub => "RUB",
        }
    }

    pub fn from_bank_code(raw: &str) -> Option<Self> {
        match raw {
            "RUB" | "643" => Some(Self::Rub),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MoneyError {
    InvalidAmount,
    CurrencyMismatch,
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Money {
    pub minor_units: i64,
    pub currency: Currency,
}

impl Money {
    pub fn checked_add(self, other: Self) -> Result<Self, MoneyError> {
        if self.currency != other.currency {
            return Err(MoneyError::CurrencyMismatch);
        }
        Self::from_wide(
            i128::from(self.minor_units) + i128::from(other.minor_units),
            self.currency,
        )
    }

    pub fn from_wide(minor_units: i128, currency: Currency) -> Result<Self, MoneyError> {
        Ok(Self {
            minor_units: i64::try_from(minor_units).map_err(|_| MoneyError::Overflow)?,
            currency,
        })
    }
}

/// Parse a bank amount's magnitude. The separate direction column supplies its sign.
/// The first discarded decimal digit decides HALF_UP exactly.
pub fn bank_magnitude(input: &str) -> Result<i64, MoneyError> {
    let input = input.trim();
    let input = input.strip_prefix('-').unwrap_or(input);
    let decimal_separator = if input.contains(',') { ',' } else { '.' };
    let (whole, fractional) = input
        .split_once(decimal_separator)
        .map_or((input, None), |(left, right)| (left, Some(right)));
    let grouping = if decimal_separator == ',' && whole.contains('.') {
        '.'
    } else {
        ' '
    };
    let whole = whole.replace(['\u{a0}', '\u{202f}'], " ");
    let mut groups = whole.split(grouping);
    let first = groups.next().unwrap_or_default();
    let mut integer = 0_i128;
    if first.is_empty() && (fractional.is_none() || !whole.is_empty()) {
        return Err(MoneyError::InvalidAmount);
    }
    let grouped = whole.contains(grouping);
    if grouped && first.len() > 3 {
        return Err(MoneyError::InvalidAmount);
    }
    for (index, group) in std::iter::once(first).chain(groups).enumerate() {
        if (index > 0 && group.len() != 3) || !group.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(MoneyError::InvalidAmount);
        }
        for digit in group.bytes() {
            integer = integer
                .checked_mul(10)
                .and_then(|value| value.checked_add(i128::from(digit - b'0')))
                .ok_or(MoneyError::Overflow)?;
        }
    }
    let fraction = fractional.unwrap_or_default();
    if (fractional.is_some() && fraction.is_empty())
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(MoneyError::InvalidAmount);
    }
    let mut digits = fraction.bytes().map(|digit| i128::from(digit - b'0'));
    let minor = 10 * digits.next().unwrap_or_default() + digits.next().unwrap_or_default();
    let rounding = i128::from(digits.next().is_some_and(|digit| digit >= 5));
    let minor = integer
        .checked_mul(100)
        .and_then(|value| value.checked_add(minor + rounding))
        .ok_or(MoneyError::Overflow)?;
    Ok(Money::from_wide(minor, Currency::Rub)?.minor_units)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_input_precision_at_half_cent() {
        for (text, minor) in [
            ("0.0049999999999999999999999999999", 0),
            ("1.234999999999999999999999999999", 123),
            ("-0.0049999999999999999999999999999", 0),
            ("0.0050000000000000000000000000001", 1),
        ] {
            assert_eq!(bank_magnitude(text), Ok(minor));
        }
    }

    #[test]
    fn exact_decimal_and_checked_limits() {
        for (text, minor) in [
            ("0", 0),
            ("-0,005", 1),
            (".00501", 1),
            ("12,344999999999999999999", 1234),
            ("1 234,565", 123457),
            ("1.234,56", 123456),
            ("92233720368547758.0749", i64::MAX),
        ] {
            assert_eq!(bank_magnitude(text), Ok(minor));
        }
        for text in ["1e3", "12 RUB", "1.2,3", "--10", "0.", "1 2", ""] {
            assert_eq!(bank_magnitude(text), Err(MoneyError::InvalidAmount));
        }
        for text in [
            "92233720368547758.075",
            "99999999999999999999999999999999999999999",
        ] {
            assert_eq!(bank_magnitude(text), Err(MoneyError::Overflow));
        }
        let rub = Currency::Rub;
        assert_eq!(
            Money::from_wide(i128::from(i64::MIN), rub)
                .unwrap()
                .minor_units,
            i64::MIN
        );
        assert_eq!(
            Money {
                minor_units: i64::MAX,
                currency: rub
            }
            .checked_add(Money {
                minor_units: 1,
                currency: rub
            }),
            Err(MoneyError::Overflow)
        );
    }
}
