//! Compatibility boundary for wire recall extensions (Spec 28 §102).
//!
//! The native engine implements the two existing bitemporal clocks
//! (`asOfValid`/`as_of_valid` and `asOfRecorded`/`as_of_recorded`). The six
//! newer recall restriction fields are not implemented here, so a request
//! carrying any of them must be explicitly refused with `unsupported_action`
//! rather than silently served as an unrestricted read. Malformed clocks are
//! rejected with `invalid_argument` for the same reason: an ignored clock must
//! never widen a historical or knowledge-cutoff query.
//!
//! Both HTTP and MCP call [`RecallCompatibility::parse`] before scope
//! resolution or any selection arm, and the same value stamps an applied
//! `recallRestrictions` receipt when the supported knowledge clock is used.

use serde_json::{json, Map, Value};

use crate::error::{CortexError, ReasonCode, Result};

/// Receipt schema shared with the TypeScript SDK (`source-filter.ts`).
pub const RECALL_RESTRICTION_RECEIPT_SCHEMA: &str = "cortex/recall-restrictions@1";

/// JavaScript `Number.MAX_SAFE_INTEGER`: clocks outside this range cannot be
/// represented exactly in the declared epoch-millisecond unit.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// The six newer restriction fields that this native build does not implement,
/// paired as `(wire spelling, canonical field name)`. Both camelCase and
/// snake_case spellings are refused.
const UNSUPPORTED_RESTRICTION_ALIASES: [(&str, &str); 11] = [
    ("pageSlug", "pageSlug"),
    ("page_slug", "pageSlug"),
    ("referenceTime", "referenceTime"),
    ("reference_time", "referenceTime"),
    ("timeZone", "timeZone"),
    ("time_zone", "timeZone"),
    ("eventInterval", "eventInterval"),
    ("event_interval", "eventInterval"),
    ("labels", "labels"),
    ("sourceContextTokens", "sourceContextTokens"),
    ("source_context_tokens", "sourceContextTokens"),
];

/// The validated clocks of one recall request plus its applied receipt.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RecallCompatibility {
    pub as_of_valid: Option<i64>,
    pub as_of_recorded: Option<i64>,
}

impl RecallCompatibility {
    /// Validate the raw request before any scope or query work happens.
    ///
    /// Unsupported extension fields are refused first with
    /// `unsupported_action`; malformed supported clocks are then refused with
    /// `invalid_argument`.
    pub fn parse(payload: &Value) -> Result<Self> {
        reject_unsupported_restriction_fields(payload)?;
        let Some(object) = payload.as_object() else {
            return Ok(Self::default());
        };
        let as_of_valid = parse_clock_aliases(object, "asOfValid", "as_of_valid")?;
        let as_of_recorded = parse_clock_aliases(object, "asOfRecorded", "as_of_recorded")?;
        Ok(Self {
            as_of_valid,
            as_of_recorded,
        })
    }

    /// Attach the applied restriction receipt for the supported knowledge
    /// clock. `asOfValid` is preserved independently and is not one of the
    /// seven receipt fields.
    pub fn attach_restriction_receipt(&self, body: &mut Value) {
        if self.as_of_recorded.is_none() {
            return;
        }
        let Some(object) = body.as_object_mut() else {
            return;
        };
        object.insert(
            "recallRestrictions".to_string(),
            json!({
                "schema": RECALL_RESTRICTION_RECEIPT_SCHEMA,
                "fields": ["asOfRecorded"],
            }),
        );
    }
}

/// Refuse any unsupported recall restriction field in either case spelling,
/// including when the value is `null` (presence alone is a request for it).
pub fn reject_unsupported_restriction_fields(payload: &Value) -> Result<()> {
    let Some(object) = payload.as_object() else {
        return Ok(());
    };
    let mut requested: Vec<String> = Vec::new();
    let mut canonical: Vec<&str> = Vec::new();
    for (wire_key, field) in UNSUPPORTED_RESTRICTION_ALIASES {
        if object.contains_key(wire_key) {
            if !canonical.contains(&field) {
                canonical.push(field);
            }
            if !requested.iter().any(|existing| existing.as_str() == wire_key) {
                requested.push(wire_key.to_string());
            }
        }
    }
    if canonical.is_empty() {
        return Ok(());
    }
    Err(CortexError::reason(
        ReasonCode::UnsupportedAction,
        format!(
            "unsupported recall restriction field(s): {} (wire: {})",
            canonical.join(", "),
            requested.join(", ")
        ),
    ))
}

fn parse_clock_aliases(object: &Map<String, Value>, camel: &str, snake: &str) -> Result<Option<i64>> {
    let mut parsed: Option<i64> = None;
    for key in [camel, snake] {
        let Some(raw) = object.get(key) else {
            continue;
        };
        let value = parse_clock_value(key, raw)?;
        if let Some(previous) = parsed {
            if previous != value {
                return Err(CortexError::reason(
                    ReasonCode::InvalidArgument,
                    format!("{camel} and {snake} disagree"),
                ));
            }
        } else {
            parsed = Some(value);
        }
    }
    Ok(parsed)
}

fn parse_clock_value(key: &str, raw: &Value) -> Result<i64> {
    let invalid = || {
        CortexError::reason(
            ReasonCode::InvalidArgument,
            format!("{key} must be an integer epoch-millisecond clock"),
        )
    };
    match raw {
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                if (0..=MAX_SAFE_INTEGER).contains(&integer) {
                    return Ok(integer);
                }
                return Err(invalid());
            }
            if let Some(float) = number.as_f64() {
                let as_int = float as i64;
                if float.is_finite()
                    && float.fract() == 0.0
                    && float >= 0.0
                    && float <= MAX_SAFE_INTEGER as f64
                    && as_int as f64 == float
                {
                    return Ok(as_int);
                }
            }
            Err(invalid())
        }
        _ => Err(invalid()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_six_new_fields_in_both_casings() {
        for key in [
            "pageSlug",
            "page_slug",
            "referenceTime",
            "reference_time",
            "timeZone",
            "time_zone",
            "eventInterval",
            "event_interval",
            "labels",
            "sourceContextTokens",
            "source_context_tokens",
        ] {
            let mut body = json!({"query": "workshop"});
            body[key] = Value::Null;
            let err = RecallCompatibility::parse(&body).expect_err(key);
            assert_eq!(err.code(), "unsupported_action", "{key}");
        }
    }

    #[test]
    fn accepts_plain_and_supported_clocks() {
        assert_eq!(
            RecallCompatibility::parse(&json!({"query": "workshop"})).expect("plain"),
            RecallCompatibility::default()
        );
        let parsed = RecallCompatibility::parse(&json!({
            "query": "workshop",
            "as_of_valid": 1_767_000_000_000i64,
            "asOfRecorded": 1_767_000_300_000.0,
        }))
        .expect("supported clocks");
        assert_eq!(parsed.as_of_valid, Some(1_767_000_000_000));
        assert_eq!(parsed.as_of_recorded, Some(1_767_000_300_000));
    }

    #[test]
    fn rejects_malformed_and_disagreeing_clocks() {
        for bad in [
            json!("1767000000000"),
            json!(true),
            json!(null),
            json!(1_767_000_000_000.5),
            json!([1_767_000_000_000i64]),
            json!({"ms": 1}),
            json!(9_007_199_254_740_992i64),
            json!(-1),
        ] {
            let body = json!({"query": "workshop", "asOfValid": bad});
            let err = RecallCompatibility::parse(&body).expect_err("malformed clock");
            assert_eq!(err.code(), "invalid_argument");
        }
        let disagree = json!({
            "query": "workshop",
            "asOfValid": 10,
            "as_of_valid": 20,
        });
        let err = RecallCompatibility::parse(&disagree).expect_err("disagreement");
        assert_eq!(err.code(), "invalid_argument");
    }

    #[test]
    fn stamps_receipt_for_supported_knowledge_clock() {
        let parsed = RecallCompatibility::parse(&json!({
            "query": "workshop",
            "as_of_recorded": 1_767_000_300_000i64,
        }))
        .expect("clock");
        let mut body = json!({"status": "ok", "items": []});
        parsed.attach_restriction_receipt(&mut body);
        assert_eq!(
            body["recallRestrictions"],
            json!({
                "schema": "cortex/recall-restrictions@1",
                "fields": ["asOfRecorded"],
            })
        );
    }
}
