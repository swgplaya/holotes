// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::identity::Error;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub struct ManualClassification {
    pub version: i64,
    pub pnl_include: Option<bool>,
    pub pnl_category_id: Option<i64>,
    pub cf_include: Option<bool>,
    pub cf_category_id: Option<i64>,
    pub comment: String,
}

impl ManualClassification {
    pub fn validate(&self, id: i64) -> Result<(), Error> {
        if id < 1
            || self.version < 0
            || self.comment.chars().count() > 4000
            || (self.pnl_include == Some(true) && self.pnl_category_id.is_none())
            || (self.cf_include == Some(true) && self.cf_category_id.is_none())
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inclusion_requires_a_category_for_each_report() {
        let mut input = ManualClassification {
            version: 0,
            pnl_include: Some(true),
            pnl_category_id: None,
            cf_include: None,
            cf_category_id: None,
            comment: String::new(),
        };
        assert_eq!(input.validate(1), Err(Error::Invalid));
        input.pnl_category_id = Some(1);
        assert!(input.validate(1).is_ok());
        input.cf_include = Some(true);
        assert_eq!(input.validate(1), Err(Error::Invalid));
        input.cf_category_id = Some(14);
        assert!(input.validate(1).is_ok());
        input.pnl_include = Some(false);
        assert!(input.validate(1).is_ok());
    }
}
