//! HippoRAG-2-style Personalized PageRank over an undirected weighted graph.
//!
//! Port of `packages/core/src/ppr.ts` with the traversal order made explicit,
//! because `abs(Δ) ≤ 1e-9` across languages survives only when the summation
//! order is identical (docs/v2/11 §6.4.2):
//!
//! - node ids sorted ascending (`BTreeSet`, byte order);
//! - neighbours accumulated in ascending node index (`BTreeMap<usize, f64>`);
//! - `f64` accumulation, `f32` output;
//! - damping `0.5` (HippoRAG-2) or `0.85` (classic PageRank), tolerance `1e-6`,
//!   `max_iterations = 30`;
//! - final ranking breaks ties by id ascending, never by hash-map order.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::error::{CortexError, ReasonCode, Result};

/// One graph node. `type` is carried for callers that sort by
/// `(scope_id, type, id)` before building the graph.
#[derive(Debug, Clone)]
pub struct PprNode {
    pub id: String,
    pub node_type: Option<String>,
}

impl PprNode {
    pub fn new(id: impl Into<String>) -> Self {
        PprNode {
            id: id.into(),
            node_type: None,
        }
    }

    pub fn typed(id: impl Into<String>, node_type: impl Into<String>) -> Self {
        PprNode {
            id: id.into(),
            node_type: Some(node_type.into()),
        }
    }
}

/// One undirected weighted edge. A missing weight is `1.0`; a non-finite or
/// non-positive weight is ignored, exactly like the TS engine.
#[derive(Debug, Clone)]
pub struct PprEdge {
    pub source: String,
    pub target: String,
    pub weight: Option<f64>,
}

impl PprEdge {
    pub fn new(source: impl Into<String>, target: impl Into<String>) -> Self {
        PprEdge {
            source: source.into(),
            target: target.into(),
            weight: None,
        }
    }

    pub fn weighted(source: impl Into<String>, target: impl Into<String>, weight: f64) -> Self {
        PprEdge {
            source: source.into(),
            target: target.into(),
            weight: Some(weight),
        }
    }
}

/// Iteration parameters. Defaults are the frozen HippoRAG-2 values.
#[derive(Debug, Clone, Copy)]
pub struct PprOptions {
    pub damping: f64,
    pub tolerance: f64,
    pub max_iterations: usize,
}

impl Default for PprOptions {
    fn default() -> Self {
        PprOptions {
            damping: 0.5,
            tolerance: 1e-6,
            max_iterations: 30,
        }
    }
}

impl PprOptions {
    /// Classic PageRank damping, for callers that need the 0.85 arm.
    pub fn with_damping(mut self, damping: f64) -> Self {
        self.damping = damping;
        self
    }

    fn validate(&self) -> Result<()> {
        if !(0.0..1.0).contains(&self.damping) || !self.damping.is_finite() {
            return Err(CortexError::reason(
                ReasonCode::InvalidArgument,
                format!("ppr: damping {} must be in [0, 1)", self.damping),
            ));
        }
        if self.tolerance <= 0.0 || !self.tolerance.is_finite() {
            return Err(CortexError::reason(
                ReasonCode::InvalidArgument,
                format!("ppr: tolerance {} must be positive", self.tolerance),
            ));
        }
        if self.max_iterations == 0 {
            return Err(CortexError::reason(
                ReasonCode::InvalidArgument,
                "ppr: max_iterations must be >= 1",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct PprResult {
    /// Ranked `(id, score)` pairs. `f64` accumulation, `f32`-cast outputs are
    /// also provided by `scores_f32`.
    pub scores: Vec<(String, f64)>,
    pub iterations: usize,
    pub converged: bool,
}

impl PprResult {
    /// `f32` view for wire output (doc §6.4.2: `f64` accumulation, `f32`
    /// output).
    pub fn scores_f32(&self) -> Vec<(String, f32)> {
        self.scores
            .iter()
            .map(|(id, score)| (id.clone(), *score as f32))
            .collect()
    }

    pub fn score(&self, id: &str) -> Option<f64> {
        self.scores
            .iter()
            .find(|(candidate, _)| candidate == id)
            .map(|(_, score)| *score)
    }

    pub fn as_map(&self) -> HashMap<String, f64> {
        self.scores.iter().cloned().collect()
    }
}

fn normalize_seeds(seeds: &HashMap<String, f64>, ordered: &[String]) -> HashMap<String, f64> {
    let mut out: HashMap<String, f64> = HashMap::new();
    let mut total = 0.0f64;
    for (id, weight) in seeds {
        if !weight.is_finite() || *weight <= 0.0 {
            continue;
        }
        *out.entry(id.clone()).or_insert(0.0) += *weight;
        total += *weight;
    }
    if total <= 0.0 {
        out.clear();
        let uniform = 1.0 / (ordered.len().max(1) as f64);
        for id in ordered {
            out.insert(id.clone(), uniform);
        }
        return out;
    }
    for weight in out.values_mut() {
        *weight /= total;
    }
    out
}

/// Personalized PageRank power iteration.
///
/// Seeds are normalised to sum 1; a graph with no positive seed falls back to
/// a uniform personalisation vector (the TS engine's behaviour). Dangling mass
/// is returned to the personalisation vector, so scores always sum to ~1.
pub fn personalized_page_rank(
    nodes: &[PprNode],
    edges: &[PprEdge],
    seeds: &HashMap<String, f64>,
    options: PprOptions,
) -> Result<PprResult> {
    options.validate()?;

    let mut ids: BTreeSet<String> = BTreeSet::new();
    for node in nodes {
        ids.insert(node.id.clone());
    }
    for edge in edges {
        ids.insert(edge.source.clone());
        ids.insert(edge.target.clone());
    }
    let ordered: Vec<String> = ids.into_iter().collect();
    let count = ordered.len();
    if count == 0 {
        return Ok(PprResult {
            scores: Vec::new(),
            iterations: 0,
            converged: true,
        });
    }

    let index: HashMap<&str, usize> = ordered
        .iter()
        .enumerate()
        .map(|(position, id)| (id.as_str(), position))
        .collect();

    // Undirected adjacency; `BTreeMap` guarantees ascending neighbour order.
    let mut adjacency: Vec<BTreeMap<usize, f64>> = vec![BTreeMap::new(); count];
    for edge in edges {
        let (Some(&from), Some(&to)) = (
            index.get(edge.source.as_str()),
            index.get(edge.target.as_str()),
        ) else {
            continue;
        };
        if from == to {
            continue;
        }
        let weight = edge.weight.unwrap_or(1.0);
        if !weight.is_finite() || weight <= 0.0 {
            continue;
        }
        *adjacency[from].entry(to).or_insert(0.0) += weight;
        *adjacency[to].entry(from).or_insert(0.0) += weight;
    }

    let out_weight: Vec<f64> = adjacency
        .iter()
        .map(|neighbours| neighbours.values().sum())
        .collect();

    let personal_map = normalize_seeds(seeds, &ordered);
    let mut personal = vec![0.0f64; count];
    for (id, weight) in &personal_map {
        if let Some(&position) = index.get(id.as_str()) {
            personal[position] = *weight;
        }
    }

    let damping = options.damping;
    let mut x = personal.clone();
    let mut y = vec![0.0f64; count];
    let mut iterations = 0;
    let mut converged = false;

    for iteration in 0..options.max_iterations {
        iterations = iteration + 1;
        y.fill(0.0);
        let mut dangling = 0.0f64;

        for node in 0..count {
            let mass = x[node];
            if mass == 0.0 {
                continue;
            }
            let weight_sum = out_weight[node];
            if weight_sum == 0.0 {
                dangling += mass;
                continue;
            }
            for (target, weight) in &adjacency[node] {
                y[*target] += (mass * weight) / weight_sum;
            }
        }

        let mut delta = 0.0f64;
        for node in 0..count {
            let next =
                (1.0 - damping) * personal[node] + damping * (y[node] + dangling * personal[node]);
            delta += (next - x[node]).abs();
            y[node] = next;
        }
        x.clone_from_slice(&y);
        if delta < options.tolerance {
            converged = true;
            break;
        }
    }

    let mut ranked: Vec<(String, f64)> = ordered.iter().cloned().zip(x.iter().copied()).collect();
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });

    Ok(PprResult {
        scores: ranked,
        iterations,
        converged,
    })
}

/// Graph-native specificity for an entity seed: `1 / max(1, evidenceDegree)`.
pub fn specificity_seed(evidence_degree: usize) -> f64 {
    1.0 / (evidence_degree.max(1) as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seeds(pairs: &[(&str, f64)]) -> HashMap<String, f64> {
        pairs
            .iter()
            .map(|(id, weight)| ((*id).to_string(), *weight))
            .collect()
    }

    fn nodes(ids: &[&str]) -> Vec<PprNode> {
        ids.iter().map(|id| PprNode::new(*id)).collect()
    }

    #[test]
    fn empty_graph_is_empty_and_converged() {
        let result =
            personalized_page_rank(&[], &[], &HashMap::new(), PprOptions::default()).expect("ppr");
        assert!(result.scores.is_empty());
        assert_eq!(result.iterations, 0);
        assert!(result.converged);
    }

    #[test]
    fn dangling_seed_keeps_all_mass() {
        let result = personalized_page_rank(
            &nodes(&["n1"]),
            &[],
            &seeds(&[("n1", 1.0)]),
            PprOptions::default(),
        )
        .expect("ppr");
        assert_eq!(result.scores.len(), 1);
        assert!((result.scores[0].1 - 1.0).abs() < 1e-9);
        assert!(result.converged);
    }

    #[test]
    fn no_seed_falls_back_to_uniform_personalisation() {
        let result = personalized_page_rank(
            &nodes(&["a", "b", "c"]),
            &[PprEdge::new("a", "b"), PprEdge::new("b", "c")],
            &seeds(&[("a", -1.0), ("b", f64::NAN)]),
            PprOptions::default(),
        )
        .expect("ppr");
        let total: f64 = result.scores.iter().map(|(_, score)| score).sum();
        assert!((total - 1.0).abs() < 1e-6, "scores sum to {total}");
        for (_, score) in &result.scores {
            assert!(*score > 0.0);
        }
    }

    #[test]
    fn two_node_fixture_matches_the_hand_computed_fixed_point() {
        // p = (1-d)e_a + d P^T p on an undirected single edge has the fixed
        // point a = 2/3, b = 1/3 for d = 0.5.
        let result = personalized_page_rank(
            &nodes(&["a", "b"]),
            &[PprEdge::new("a", "b")],
            &seeds(&[("a", 1.0)]),
            PprOptions::default(),
        )
        .expect("ppr");
        assert!(result.converged);
        assert!(result.iterations <= 30);
        let a = result.score("a").expect("a");
        let b = result.score("b").expect("b");
        assert!((a - 2.0 / 3.0).abs() < 1e-4, "a = {a}");
        assert!((b - 1.0 / 3.0).abs() < 1e-4, "b = {b}");
        assert_eq!(result.scores[0].0, "a");
    }

    #[test]
    fn ties_break_by_id_ascending_and_never_by_hash_order() {
        let graph_edges = [PprEdge::new("a", "hub"), PprEdge::new("hub", "z")];
        let reversed_edges = [PprEdge::new("hub", "z"), PprEdge::new("a", "hub")];
        let seed = seeds(&[("hub", 1.0)]);
        let first = personalized_page_rank(
            &nodes(&["z", "hub", "a"]),
            &graph_edges,
            &seed,
            PprOptions::default(),
        )
        .expect("ppr");
        let second = personalized_page_rank(
            &nodes(&["a", "hub", "z"]),
            &reversed_edges,
            &seed,
            PprOptions::default(),
        )
        .expect("ppr");
        assert_eq!(
            first.scores, second.scores,
            "edge insertion order is not semantic"
        );
        for window in first.scores.windows(2) {
            let (left_id, left_score) = (&window[0].0, window[0].1);
            let (right_id, right_score) = (&window[1].0, window[1].1);
            assert!(
                left_score > right_score || (left_score == right_score && left_id < right_id),
                "tie {left_id}/{right_id} not broken by id"
            );
        }
    }

    #[test]
    fn damping_085_is_accepted_and_still_normalises() {
        let result = personalized_page_rank(
            &nodes(&["a", "b", "c"]),
            &[PprEdge::weighted("a", "b", 2.0), PprEdge::new("b", "c")],
            &seeds(&[("a", 1.0)]),
            PprOptions::default().with_damping(0.85),
        )
        .expect("ppr");
        let total: f64 = result.scores.iter().map(|(_, score)| score).sum();
        assert!((total - 1.0).abs() < 1e-6);
        assert!(result.score("a").unwrap() > result.score("c").unwrap());
    }

    #[test]
    fn invalid_parameters_are_rejected() {
        let graph = nodes(&["a"]);
        assert!(personalized_page_rank(
            &graph,
            &[],
            &HashMap::new(),
            PprOptions::default().with_damping(1.0)
        )
        .is_err());
        assert!(personalized_page_rank(
            &graph,
            &[],
            &HashMap::new(),
            PprOptions {
                tolerance: 0.0,
                ..PprOptions::default()
            }
        )
        .is_err());
        assert!(personalized_page_rank(
            &graph,
            &[],
            &HashMap::new(),
            PprOptions {
                max_iterations: 0,
                ..PprOptions::default()
            }
        )
        .is_err());
    }

    #[test]
    fn self_loops_and_bad_weights_are_ignored() {
        let result = personalized_page_rank(
            &nodes(&["a"]),
            &[
                PprEdge::new("a", "a"),
                PprEdge::weighted("a", "b", 0.0),
                PprEdge::weighted("a", "c", f64::INFINITY),
            ],
            &seeds(&[("a", 1.0)]),
            PprOptions::default(),
        )
        .expect("ppr");
        assert!((result.score("a").expect("a") - 1.0).abs() < 1e-9);
        assert!(result.score("b").expect("b") < 1e-9);
        assert!(result.score("c").expect("c") < 1e-9);
    }

    #[test]
    fn specificity_seed_is_bounded() {
        assert_eq!(specificity_seed(0), 1.0);
        assert_eq!(specificity_seed(4), 0.25);
    }
}
