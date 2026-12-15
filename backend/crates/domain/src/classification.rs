// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

/// A report decision is independent of the decision for the other report.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReportDecision {
    Unspecified,
    Excluded,
    Included { has_category: bool },
}

impl ReportDecision {
    pub const fn from_legacy(include: Option<bool>, has_category: bool) -> Self {
        match include {
            None => Self::Unspecified,
            Some(false) => Self::Excluded,
            Some(true) => Self::Included { has_category },
        }
    }

    pub const fn is_pending(self) -> bool {
        matches!(
            self,
            Self::Unspecified
                | Self::Included {
                    has_category: false
                }
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Classification {
    pub pnl: ReportDecision,
    pub cash_flow: ReportDecision,
}

impl Classification {
    pub const fn is_pending(self) -> bool {
        self.pnl.is_pending() || self.cash_flow.is_pending()
    }

    pub const fn legacy_status(self) -> &'static str {
        match (self.pnl, self.cash_flow) {
            (ReportDecision::Unspecified, ReportDecision::Unspecified) => "unclassified",
            (ReportDecision::Unspecified, _) | (_, ReportDecision::Unspecified) => "partial",
            _ => "classified",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Classification, ReportDecision};

    #[test]
    fn pending_matches_legacy_for_each_independent_report() {
        let decisions = [
            (ReportDecision::Unspecified, true),
            (ReportDecision::Excluded, false),
            (
                ReportDecision::Included {
                    has_category: false,
                },
                true,
            ),
            (ReportDecision::Included { has_category: true }, false),
        ];
        for (pnl, pnl_pending) in decisions {
            for (cash_flow, cash_flow_pending) in decisions {
                assert_eq!(
                    Classification { pnl, cash_flow }.is_pending(),
                    pnl_pending || cash_flow_pending
                );
            }
        }
        assert_eq!(
            Classification {
                pnl: ReportDecision::Unspecified,
                cash_flow: ReportDecision::Excluded
            }
            .legacy_status(),
            "partial"
        );
        assert_eq!(
            Classification {
                pnl: ReportDecision::Unspecified,
                cash_flow: ReportDecision::Unspecified
            }
            .legacy_status(),
            "unclassified"
        );
    }
}
