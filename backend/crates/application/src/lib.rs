//! Storage-independent readiness contract.
use holotes_domain::SchemaVersion;
use std::{future::Future, pin::Pin};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReadinessError {
    DatabaseUnavailable,
    SchemaIncompatible,
}

pub type ReadinessResult = Result<SchemaVersion, ReadinessError>;

pub trait ReadinessProbe: Send + Sync {
    fn check(&self) -> Pin<Box<dyn Future<Output = ReadinessResult> + Send + '_>>;
}
pub use holotes_domain::SchemaVersion as Version;
pub mod banking;
pub mod identity;
