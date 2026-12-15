// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

//! Domain vocabulary for the system foundation.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SchemaVersion(pub i64);
pub mod classification;
pub mod identity;
pub mod money;
pub mod rules;
