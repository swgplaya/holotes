// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_domain::identity::Role;
use serde::Serialize;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Unavailable,
    Invalid,
    AmountOverflow,
    InvalidPasswordLength,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    SessionChanged,
    ClassificationConflict,
    RuleCategoryUnknown,
    RuleCategoryAmbiguous,
    LastAdministrator,
    RateLimited,
    BankCapacity,
    BankBusy,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    ReadData,
    EditData,
    ReadFinance,
    EditFinance,
    AdministerFinancialData,
    AdministerIdentity,
    ManageProfile,
}

impl Permission {
    pub const ALL: [Self; 7] = [
        Self::ReadData,
        Self::EditData,
        Self::ReadFinance,
        Self::EditFinance,
        Self::AdministerFinancialData,
        Self::AdministerIdentity,
        Self::ManageProfile,
    ];

    pub fn allows(self, role: Role) -> bool {
        match role {
            Role::Administrator => true,
            Role::Editor => !matches!(
                self,
                Self::AdministerFinancialData | Self::AdministerIdentity
            ),
            Role::Viewer => matches!(self, Self::ReadFinance | Self::ManageProfile),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Profile {
    #[serde(flatten)]
    pub user: User,
    pub current_session_id: Uuid,
    pub company_name: String,
    pub permissions: Vec<Permission>,
}

#[derive(Debug, Serialize)]
pub struct User {
    pub id: Uuid,
    pub login: String,
    pub role: String,
    pub active: bool,
    pub locale: String,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

impl User {
    pub fn require_admin(&self) -> Result<(), Error> {
        self.require(Permission::AdministerIdentity)
    }

    pub fn require(&self, permission: Permission) -> Result<(), Error> {
        if self.active && Role::parse(&self.role).is_some_and(|role| permission.allows(role)) {
            Ok(())
        } else {
            Err(Error::Forbidden)
        }
    }
}

#[derive(Clone, Copy)]
pub struct SessionPolicy {
    pub absolute_seconds: i64,
    pub idle_seconds: i64,
}

#[derive(Debug, Serialize)]
pub struct Session {
    pub id: Uuid,
    pub current: bool,
    pub created_at: i64,
    pub last_seen_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Serialize)]
pub struct AuditEvent {
    pub id: i64,
    pub action: String,
    pub actor_id: Option<Uuid>,
    pub actor_login: Option<String>,
    pub target_id: Option<Uuid>,
    pub target_login: Option<String>,
    pub request_id: Option<String>,
    pub bank_batch_id: Option<Uuid>,
    pub bank_transaction_id: Option<String>,
    pub occurred_at: i64,
}

pub struct Principal {
    pub user: User,
    pub session_id: Uuid,
}

#[derive(Clone, Copy)]
pub struct ExpectedSession {
    pub user_id: Uuid,
    pub session_id: Uuid,
}

impl ExpectedSession {
    pub fn require_match(self, principal: &Principal) -> Result<(), Error> {
        if self.user_id == principal.user.id && self.session_id == principal.session_id {
            Ok(())
        } else {
            Err(Error::SessionChanged)
        }
    }
}

pub struct Credentials {
    pub id: Uuid,
    pub password_hash: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn financial_read_does_not_grant_standalone_data_or_mutation_access() {
        for (role, expected) in [
            (Role::Administrator, [true; 7]),
            (Role::Editor, [true, true, true, true, false, false, true]),
            (
                Role::Viewer,
                [false, false, true, false, false, false, true],
            ),
        ] {
            assert_eq!(
                Permission::ALL.map(|permission| permission.allows(role)),
                expected
            );
        }
    }
}
