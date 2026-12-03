//! Domain vocabulary for the system foundation.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SchemaVersion(pub i64);
pub mod identity;
pub mod money;
