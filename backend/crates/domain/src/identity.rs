// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    Administrator,
    Editor,
    Viewer,
}

impl Role {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "administrator" => Some(Self::Administrator),
            "editor" => Some(Self::Editor),
            "viewer" => Some(Self::Viewer),
            _ => None,
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::Administrator => "administrator",
            Self::Editor => "editor",
            Self::Viewer => "viewer",
        }
    }
}

pub fn normalize_login(value: &str) -> Option<String> {
    let value = value.trim();
    ((3..=64).contains(&value.len())
        && value
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')))
    .then(|| value.to_ascii_lowercase())
}

pub fn valid_password(value: &str) -> bool {
    (1..=128).contains(&value.chars().count())
}

pub fn weak_password(value: &str) -> bool {
    value.chars().count() < 15
}

pub fn valid_locale(value: &str) -> bool {
    let mut parts = value.split('-');
    value.len() <= 35
        && parts.next().is_some_and(|part| {
            (2..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphabetic())
        })
        && parts.all(|part| {
            (1..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_input_boundaries() {
        assert_eq!(normalize_login("  User-01 "), Some("user-01".into()));
        for invalid in ["-user", "u", "u ser", "пользователь"] {
            assert_eq!(normalize_login(invalid), None);
        }
        assert!(valid_locale("ru-RU"));
        assert!(!valid_locale("ru--RU"));
        assert!(valid_password("достаточно длинный пароль"));
        assert!(valid_password(" "));
        assert!(valid_password("🦊"));
        assert!(valid_password(&"🦊".repeat(128)));
        assert!(!valid_password(""));
        assert!(!valid_password(&"🦊".repeat(129)));
        assert!(weak_password("я"));
    }
}
