//! `cortexd-full` CPU embedder via `ort` (ONNX Runtime), feature `ort`.
//!
//! Not part of the default artifact: `cortexd` (Tier 0) must stay hermetic and
//! never links ORT (docs/v2/11 §6.3). This module only exists under
//! `--features ort`, and the release workflow publishes the result as
//! `cortexd-full`, separately attested.
//!
//! Model weights are never embedded: the loader takes a path under
//! `$CORTEX_HOME/models/` that `cortexd models install <id>` verified against a
//! pinned SHA-256 from `models.lock`. `embedder_id` always stamps dtype and the
//! ORT minor version, because ONNX kernels are not bit-exact across versions
//! (§1.2: `abs(cos) >= 0.9999` for the same id, re-embed otherwise).

use std::path::Path;

use ort::environment::Environment;
use ort::session::{builder::GraphOptimizationLevel, Session};
use ort::value::Tensor;

use crate::error::{CortexError, ReasonCode, Result};

/// One loaded embedding graph plus the identity it stamps on records.
pub struct OnnxEmbedder {
    session: Session,
    /// Kept alive for the lifetime of the session (ORT environments are
    /// process-global handles; dropping early is not worth the risk).
    _environment: Environment,
    embedder_id: String,
    dim: usize,
    input_name: String,
}

impl OnnxEmbedder {
    /// Load a graph and pin its identity, e.g.
    /// `granite-embedding-97m-multilingual-r2@384:q8:ort1.22`.
    pub fn load(
        model_path: impl AsRef<Path>,
        embedder_id: impl Into<String>,
        dim: usize,
        intra_threads: usize,
    ) -> Result<Self> {
        let intra_threads = intra_threads.max(1);
        let environment = ort::init().with_name("cortexd").build().map_err(|err| {
            CortexError::reason(
                ReasonCode::InternalError,
                format!("ort: cannot create environment: {err}"),
            )
        })?;
        let session = Session::builder(&environment)
            .map_err(ort_error)?
            .with_optimization_level(GraphOptimizationLevel::Level3)
            .map_err(ort_error)?
            .with_intra_threads(intra_threads)
            .map_err(ort_error)?
            .commit_from_file(model_path.as_ref())
            .map_err(|err| {
                CortexError::reason(
                    ReasonCode::InvalidArgument,
                    format!("ort: cannot load model: {err}"),
                )
            })?;
        let input_name = session
            .inputs()
            .first()
            .map(|input| input.name().to_string())
            .ok_or_else(|| {
                CortexError::reason(ReasonCode::InvalidArgument, "ort: model has no inputs")
            })?;
        Ok(OnnxEmbedder {
            session,
            _environment: environment,
            embedder_id: embedder_id.into(),
            dim,
            input_name,
        })
    }

    /// Identity stamped into `vectors.embedder_id` and evidence rows.
    pub fn embedder_id(&self) -> &str {
        &self.embedder_id
    }

    pub fn dim(&self) -> usize {
        self.dim
    }

    /// Embed one token-id batch (`input_ids`, `attention_mask` are
    /// `[batch, seq]` i64, the standard HF export shape).
    pub fn embed(
        &mut self,
        input_ids: &[i64],
        attention_mask: &[i64],
        sequence_len: usize,
    ) -> Result<Vec<f32>> {
        let batch = 1i64;
        let seq = sequence_len as i64;
        if input_ids.is_empty() || attention_mask.len() != input_ids.len() {
            return Err(CortexError::reason(
                ReasonCode::InvalidArgument,
                "ort: empty or mismatched input_ids/attention_mask",
            ));
        }
        let ids = Tensor::from_array((vec![batch, seq], input_ids.to_vec())).map_err(ort_error)?;
        let mask =
            Tensor::from_array((vec![batch, seq], attention_mask.to_vec())).map_err(ort_error)?;
        let outputs = self
            .session
            .run(ort::inputs![
                self.input_name.as_str() => ids,
                "attention_mask" => mask,
            ])
            .map_err(ort_error)?;
        let (shape, data) = outputs[0].try_extract_tensor::<f32>().map_err(ort_error)?;
        let total = shape.num_elements();
        if total < self.dim {
            return Err(CortexError::reason(
                ReasonCode::EmbedderMismatch,
                format!(
                    "ort: model returned {total} values, embedder_id '{}' expects {}",
                    self.embedder_id, self.dim
                ),
            ));
        }
        // Mean-pool the token axis when the graph emits [batch, seq, dim].
        let pooled = if shape.len() == 3 {
            let seq_len = shape[1] as usize;
            let mut pooled = vec![0f32; self.dim];
            for token in 0..seq_len {
                for dim in 0..self.dim {
                    pooled[dim] += data[token * self.dim + dim];
                }
            }
            let scale = 1.0 / (seq_len.max(1) as f32);
            for value in pooled.iter_mut() {
                *value *= scale;
            }
            pooled
        } else {
            data[..self.dim].to_vec()
        };
        Ok(l2_normalize(pooled))
    }
}

fn ort_error(err: impl std::fmt::Display) -> CortexError {
    CortexError::reason(ReasonCode::InternalError, format!("ort: {err}"))
}

/// L2-normalise so cosine is a dot product downstream.
pub fn l2_normalize(mut vector: Vec<f32>) -> Vec<f32> {
    let norm = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
    if norm > 0.0 {
        for value in vector.iter_mut() {
            *value /= norm;
        }
    }
    vector
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn l2_normalize_is_unit_length() {
        let normalized = l2_normalize(vec![3.0, 4.0]);
        assert!((normalized[0] - 0.6).abs() < 1e-6);
        assert!((normalized[1] - 0.8).abs() < 1e-6);
        assert_eq!(l2_normalize(vec![0.0, 0.0]), vec![0.0, 0.0]);
    }
}
