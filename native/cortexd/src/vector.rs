//! Scope-partitioned binary-quantized vector index.
//!
//! Port of `packages/core/src/vector-index.ts` onto a flat `Vec<u32>`:
//!
//! - stage 1 scans binary codes with a tight XOR + `count_ones()` Hamming loop
//!   (`u32::count_ones` compiles to `popcnt`/`VPOPCNTDQ`/NEON `vcnt` depending on
//!   the target, so the scalar source is already the SIMD kernel);
//! - stage 2 re-scores a bounded shortlist with exact `f32` cosine, falling back
//!   to Int8 cosine when no exact copy is available;
//! - ties break by `(distance, slot)` in stage 1 and `(score desc, owner_id)`
//!   in stage 2, identical to the JS engine, so a 32-way tie orders the same.
//!
//! The index is a pure cache: SQLite stays authoritative.

use std::cmp::Ordering;
use std::collections::HashMap;

use crate::model::OwnerType;

/// Minimum stage-1 shortlist, regardless of `top_k`.
pub const SHORTLIST_FLOOR: usize = 64;

/// Stage-1 multiplier over `top_k` (matches `max(64, topK * 12)`).
pub const SHORTLIST_MULTIPLIER: usize = 12;

/// `popcount32` — the scalar twin of the SIMD kernel. Results are integers, so
/// SIMD and scalar shortlists are identical by construction.
#[inline]
pub fn popcount32(value: u32) -> u32 {
    value.count_ones()
}

/// Hamming distance over two binary codes. Tails are treated as zero words,
/// never over-read (`rust.bitvector_parity`).
pub fn hamming_distance(a: &[u32], b: &[u32]) -> u32 {
    let len = a.len().min(b.len());
    let mut distance = 0u32;
    for index in 0..len {
        distance += popcount32(a[index] ^ b[index]);
    }
    distance
}

/// Binary quantization: `1` iff the component is strictly positive, packed
/// little-endian per u32 word (`quantizeBinary`).
pub fn quantize_binary(vector: &[f32]) -> Vec<u32> {
    let words = vector.len().div_ceil(32);
    let mut out = vec![0u32; words];
    for (index, value) in vector.iter().enumerate() {
        if *value > 0.0 {
            out[index / 32] |= 1u32 << (index % 32);
        }
    }
    out
}

/// Int8 quantization with max-abs scaling (`quantizeInt8`). Rounding follows
/// JS `Math.round` (half toward +infinity), not Rust's half-away-from-zero.
pub fn quantize_int8(vector: &[f32]) -> Vec<i8> {
    let mut out = vec![0i8; vector.len()];
    let max_abs = vector.iter().fold(0f32, |acc, value| acc.max(value.abs()));
    if max_abs == 0.0 {
        return out;
    }
    let scale = 127.0 / max_abs;
    for (index, value) in vector.iter().enumerate() {
        let scaled = js_round(value * scale);
        out[index] = scaled.clamp(-127.0, 127.0) as i8;
    }
    out
}

/// JS `Math.round`: nearest integer, ties toward +infinity.
#[inline]
fn js_round(value: f32) -> f32 {
    if value >= 0.0 {
        (value + 0.5).floor()
    } else {
        (value - 0.5).ceil()
    }
}

/// Exact Float32 cosine (`cosineFloat32`), accumulated in f32 like the JS
/// engine. Mismatched lengths score 0 instead of panicking.
pub fn cosine_f32(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0f32;
    let mut norm_a = 0f32;
    let mut norm_b = 0f32;
    for index in 0..a.len() {
        dot += a[index] * b[index];
        norm_a += a[index] * a[index];
        norm_b += b[index] * b[index];
    }
    if norm_a == 0.0 || norm_b == 0.0 {
        return 0.0;
    }
    dot / (norm_a * norm_b).sqrt()
}

/// Int8 cosine (`cosineInt8`), accumulated in i32 like the JS engine.
pub fn cosine_i8(a: &[i8], b: &[i8]) -> f32 {
    let len = a.len().min(b.len());
    let mut dot = 0i32;
    let mut norm_a = 0i32;
    let mut norm_b = 0i32;
    for index in 0..len {
        let x = a[index] as i32;
        let y = b[index] as i32;
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    if norm_a == 0 || norm_b == 0 {
        return 0.0;
    }
    dot as f32 / ((norm_a as f32) * (norm_b as f32)).sqrt()
}

/// Cache key for one owner row (`vectorIndexKey`).
pub fn vector_index_key(owner_type: OwnerType, owner_id: &str) -> String {
    format!("{}:{}", owner_type.as_str(), owner_id)
}

// ---------------------------------------------------------------------------
// Blob codecs (SQLite BLOB ⇄ typed vectors)
// ---------------------------------------------------------------------------

/// `u32` words → little-endian bytes for the `vectors.binary` BLOB.
pub fn words_to_bytes(words: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len() * 4);
    for word in words {
        out.extend_from_slice(&word.to_le_bytes());
    }
    out
}

/// `vectors.binary` BLOB → words (`bytesToUint32`, truncating a partial tail).
pub fn bytes_to_words(bytes: &[u8]) -> Vec<u32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// `i8` payload → bytes for the `vectors.int8` BLOB.
pub fn int8_to_bytes(values: &[i8]) -> Vec<u8> {
    values.iter().map(|value| *value as u8).collect()
}

/// `vectors.int8` BLOB → `i8` values.
pub fn bytes_to_int8(bytes: &[u8]) -> Vec<i8> {
    bytes.iter().map(|byte| *byte as i8).collect()
}

/// `f32` payload → little-endian bytes for the `vectors.float` BLOB.
pub fn floats_to_bytes(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for value in values {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

/// `vectors.float` BLOB → `f32` values.
pub fn bytes_to_floats(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

#[derive(Debug, Clone)]
struct Slot {
    owner_type: OwnerType,
    owner_id: String,
}

/// One stage-2 candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Candidate {
    distance: u32,
    slot: usize,
}

impl Ord for Candidate {
    fn cmp(&self, other: &Self) -> Ordering {
        // Max-heap: largest distance first; on a tie the larger slot is
        // "greater" and therefore evicted first, which keeps the earlier slot
        // (the JS engine's keep-first behaviour).
        self.distance
            .cmp(&other.distance)
            .then(self.slot.cmp(&other.slot))
    }
}

impl PartialOrd for Candidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone)]
struct Partition {
    scope_id: String,
    embedder_id: String,
    dim: u32,
    words_per_vec: usize,
    bits: Vec<u32>,
    int8: Option<Vec<i8>>,
    slots: Vec<Slot>,
    slot_of: HashMap<String, usize>,
}

impl Partition {
    fn new(scope_id: &str, embedder_id: &str, dim: u32) -> Self {
        Partition {
            scope_id: scope_id.to_string(),
            embedder_id: embedder_id.to_string(),
            dim,
            words_per_vec: (dim as usize).div_ceil(32).max(1),
            bits: Vec::new(),
            int8: None,
            slots: Vec::new(),
            slot_of: HashMap::new(),
        }
    }

    fn size(&self) -> usize {
        self.slots.len()
    }

    fn binary_bytes(&self) -> usize {
        self.slots.len() * self.words_per_vec * 4
    }

    fn grow(&mut self, min_slots: usize) {
        let current = self.bits.len() / self.words_per_vec;
        if min_slots <= current {
            return;
        }
        let mut capacity = current.max(8);
        while capacity < min_slots {
            capacity *= 2;
        }
        self.bits.resize(capacity * self.words_per_vec, 0);
        if let Some(int8) = &mut self.int8 {
            int8.resize(capacity * self.dim as usize, 0);
        }
    }

    fn ensure_int8(&mut self) -> &mut Vec<i8> {
        if self.int8.is_none() {
            let capacity = self.bits.len() / self.words_per_vec;
            self.int8 = Some(vec![0i8; capacity * self.dim as usize]);
        }
        self.int8.as_mut().expect("int8 just created")
    }

    fn upsert(
        &mut self,
        owner_type: OwnerType,
        owner_id: &str,
        binary: &[u32],
        int8: Option<&[i8]>,
    ) {
        let key = vector_index_key(owner_type, owner_id);
        let slot = match self.slot_of.get(&key).copied() {
            Some(slot) => {
                self.slots[slot] = Slot {
                    owner_type,
                    owner_id: owner_id.to_string(),
                };
                slot
            }
            None => {
                self.grow(self.slots.len() + 1);
                let slot = self.slots.len();
                self.slots.push(Slot {
                    owner_type,
                    owner_id: owner_id.to_string(),
                });
                self.slot_of.insert(key, slot);
                slot
            }
        };

        let words = self.words_per_vec;
        let base = slot * words;
        for word in 0..words {
            self.bits[base + word] = binary.get(word).copied().unwrap_or(0);
        }

        match int8 {
            Some(payload) => {
                let dim = self.dim as usize;
                let target = self.ensure_int8();
                let offset = slot * dim;
                let copy = payload.len().min(dim);
                target[offset..offset + copy].copy_from_slice(&payload[..copy]);
                for value in target[offset + copy..offset + dim].iter_mut() {
                    *value = 0;
                }
            }
            None => {
                if let Some(target) = &mut self.int8 {
                    let dim = self.dim as usize;
                    let offset = slot * dim;
                    for value in target[offset..offset + dim].iter_mut() {
                        *value = 0;
                    }
                }
            }
        }
    }

    fn remove(&mut self, owner_id: &str) -> bool {
        let evidence_key = vector_index_key(OwnerType::Evidence, owner_id);
        let belief_key = vector_index_key(OwnerType::Belief, owner_id);
        let key = if self.slot_of.contains_key(&evidence_key) {
            evidence_key
        } else {
            belief_key
        };
        let Some(slot) = self.slot_of.get(&key).copied() else {
            return false;
        };
        let last = self.slots.len() - 1;
        let words = self.words_per_vec;
        if slot != last {
            let moved = self.slots[last].clone();
            self.slots[slot] = moved.clone();
            self.slot_of
                .insert(vector_index_key(moved.owner_type, &moved.owner_id), slot);
            let (from, to) = (last * words, (last + 1) * words);
            let moved_bits: Vec<u32> = self.bits[from..to].to_vec();
            self.bits[slot * words..(slot + 1) * words].copy_from_slice(&moved_bits);
            if let Some(int8) = &mut self.int8 {
                let dim = self.dim as usize;
                let moved_int8: Vec<i8> = int8[last * dim..(last + 1) * dim].to_vec();
                int8[slot * dim..(slot + 1) * dim].copy_from_slice(&moved_int8);
            }
        }
        self.slots.pop();
        self.slot_of.remove(&key);
        let len = self.slots.len();
        for word in len * words..(len + 1) * words {
            if word < self.bits.len() {
                self.bits[word] = 0;
            }
        }
        if let Some(int8) = &mut self.int8 {
            let dim = self.dim as usize;
            for value in int8[len * dim..(len + 1) * dim].iter_mut() {
                *value = 0;
            }
        }
        true
    }

    fn read_int8(&self, slot: usize) -> Option<&[i8]> {
        let dim = self.dim as usize;
        self.int8
            .as_ref()
            .map(|values| &values[slot * dim..(slot + 1) * dim])
    }

    fn search(&self, query: &SearchQuery<'_>) -> SearchResult {
        let count = self.slots.len();
        if count == 0 {
            return SearchResult::empty();
        }
        let words = self.words_per_vec;
        let query_bits = if query.query_binary.len() == words {
            query.query_binary.to_vec()
        } else {
            let mut padded = vec![0u32; words];
            let copy = query.query_binary.len().min(words);
            padded[..copy].copy_from_slice(&query.query_binary[..copy]);
            padded
        };

        let shortlist_cap = query
            .shortlist_k
            .unwrap_or_else(|| (query.top_k.max(1) * SHORTLIST_MULTIPLIER).max(SHORTLIST_FLOOR))
            .clamp(1, count);

        let mut heap: std::collections::BinaryHeap<Candidate> =
            std::collections::BinaryHeap::with_capacity(shortlist_cap + 1);
        for slot in 0..count {
            if let Some(filter) = query.item_type {
                if self.slots[slot].owner_type != filter {
                    continue;
                }
            }
            let base = slot * words;
            let mut distance = 0u32;
            for word in 0..words {
                distance += popcount32(self.bits[base + word] ^ query_bits[word]);
            }
            let candidate = Candidate { distance, slot };
            if heap.len() < shortlist_cap {
                heap.push(candidate);
            } else if let Some(worst) = heap.peek() {
                if candidate < *worst {
                    heap.pop();
                    heap.push(candidate);
                }
            }
        }

        let mut shortlisted: Vec<Candidate> = heap.into_vec();
        shortlisted.sort_unstable_by(|a, b| a.distance.cmp(&b.distance).then(a.slot.cmp(&b.slot)));

        let query_int8 = query.query_int8.map(|values| values.to_vec());
        let mut hits: Vec<VectorHit> = Vec::with_capacity(shortlisted.len());
        for candidate in &shortlisted {
            let slot = &self.slots[candidate.slot];
            let key = vector_index_key(slot.owner_type, &slot.owner_id);
            let mut score = 0f32;
            let exact = query.exact.and_then(|map| map.get(&key));
            match exact {
                Some(vector) if vector.len() == query.query_float.len() => {
                    score = cosine_f32(query.query_float, vector);
                }
                _ => {
                    if let (Some(query_i8), Some(stored)) =
                        (query_int8.as_deref(), self.read_int8(candidate.slot))
                    {
                        score = cosine_i8(query_i8, stored);
                    }
                }
            }
            if score < query.min_cosine {
                continue;
            }
            hits.push(VectorHit {
                owner_type: slot.owner_type,
                owner_id: slot.owner_id.clone(),
                distance: candidate.distance,
                score,
            });
        }
        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(Ordering::Equal)
                .then_with(|| a.owner_id.cmp(&b.owner_id))
        });
        let top_k = query.top_k.max(1);
        hits.truncate(top_k);
        SearchResult {
            hits,
            scanned: count,
            shortlisted: shortlisted.len(),
        }
    }
}

/// One stage-2 hit. `distance` is the integer Hamming distance (reproducible);
/// `score` is exact cosine when available, Int8 cosine otherwise.
#[derive(Debug, Clone)]
pub struct VectorHit {
    pub owner_type: OwnerType,
    pub owner_id: String,
    pub distance: u32,
    pub score: f32,
}

#[derive(Debug, Clone, Default)]
pub struct SearchResult {
    pub hits: Vec<VectorHit>,
    pub scanned: usize,
    pub shortlisted: usize,
}

impl SearchResult {
    fn empty() -> Self {
        SearchResult::default()
    }
}

/// Everything a search needs. `exact` is a batch resolver keyed by
/// `vector_index_key`, mirroring `VectorIndexQuery.exactVectors`.
pub struct SearchQuery<'a> {
    pub scope_id: &'a str,
    pub embedder_id: &'a str,
    pub dim: u32,
    pub query_binary: &'a [u32],
    pub query_float: &'a [f32],
    pub query_int8: Option<&'a [i8]>,
    pub item_type: Option<OwnerType>,
    pub top_k: usize,
    pub shortlist_k: Option<usize>,
    pub min_cosine: f32,
    pub exact: Option<&'a HashMap<String, Vec<f32>>>,
}

#[derive(Debug, Clone)]
pub struct IndexStats {
    pub partitions: usize,
    pub vectors: usize,
    pub binary_bytes: usize,
}

/// Dense bit-vector cache partitioned by `(scope_id, embedder_id, dim)`.
#[derive(Debug, Default)]
pub struct BinaryVectorIndex {
    partitions: HashMap<(String, String, u32), Partition>,
    owner_partition: HashMap<String, (String, String, u32)>,
}

impl BinaryVectorIndex {
    pub fn new() -> Self {
        BinaryVectorIndex::default()
    }

    fn partition_key(scope_id: &str, embedder_id: &str, dim: u32) -> (String, String, u32) {
        (scope_id.to_string(), embedder_id.to_string(), dim)
    }

    #[allow(clippy::too_many_arguments)] // mirrors the frozen VectorIndexRow shape
    pub fn upsert(
        &mut self,
        owner_type: OwnerType,
        owner_id: &str,
        scope_id: &str,
        embedder_id: &str,
        dim: u32,
        binary: &[u32],
        int8: Option<&[i8]>,
    ) {
        if owner_id.is_empty() {
            return;
        }
        let key = Self::partition_key(scope_id, embedder_id, dim);
        if let Some(previous) = self.owner_partition.get(owner_id).cloned() {
            if previous != key {
                if let Some(partition) = self.partitions.get_mut(&previous) {
                    partition.remove(owner_id);
                }
            }
        }
        let partition = self
            .partitions
            .entry(key.clone())
            .or_insert_with(|| Partition::new(scope_id, embedder_id, dim));
        partition.upsert(owner_type, owner_id, binary, int8);
        self.owner_partition.insert(owner_id.to_string(), key);
    }

    /// Evict a vector immediately: a retraction must not leave a stale slot.
    pub fn remove(&mut self, owner_id: &str) -> bool {
        let Some(key) = self.owner_partition.get(owner_id).cloned() else {
            return false;
        };
        let removed = match self.partitions.get_mut(&key) {
            Some(partition) => partition.remove(owner_id),
            None => false,
        };
        if removed {
            self.owner_partition.remove(owner_id);
        }
        removed
    }

    pub fn clear(&mut self, scope_id: Option<&str>) {
        match scope_id {
            None => {
                self.partitions.clear();
                self.owner_partition.clear();
            }
            Some(scope) => {
                let stale: Vec<(String, String, u32)> = self
                    .partitions
                    .iter()
                    .filter(|(_, partition)| partition.scope_id == scope)
                    .map(|(key, _)| key.clone())
                    .collect();
                for key in stale {
                    self.partitions.remove(&key);
                }
                self.owner_partition.retain(|_, key| key.0 != scope);
            }
        }
    }

    pub fn has(&self, owner_id: &str) -> bool {
        self.owner_partition.contains_key(owner_id)
    }

    pub fn size(&self, scope_id: Option<&str>, embedder_id: Option<&str>) -> usize {
        self.partitions
            .values()
            .filter(|partition| scope_id.is_none_or(|scope| partition.scope_id == scope))
            .filter(|partition| embedder_id.is_none_or(|id| partition.embedder_id == id))
            .map(Partition::size)
            .sum()
    }

    pub fn stats(&self) -> IndexStats {
        let mut stats = IndexStats {
            partitions: self.partitions.len(),
            vectors: 0,
            binary_bytes: 0,
        };
        for partition in self.partitions.values() {
            stats.vectors += partition.size();
            stats.binary_bytes += partition.binary_bytes();
        }
        stats
    }

    pub fn search(&self, query: &SearchQuery<'_>) -> SearchResult {
        match self.partitions.get(&Self::partition_key(
            query.scope_id,
            query.embedder_id,
            query.dim,
        )) {
            Some(partition) => partition.search(query),
            None => SearchResult::empty(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index_with(rows: &[(&str, &[f32])]) -> (BinaryVectorIndex, HashMap<String, Vec<f32>>) {
        let mut index = BinaryVectorIndex::new();
        let mut exact = HashMap::new();
        for (owner_id, vector) in rows {
            let binary = quantize_binary(vector);
            let int8 = quantize_int8(vector);
            index.upsert(
                OwnerType::Belief,
                owner_id,
                "sc_test",
                "test@2:d",
                vector.len() as u32,
                &binary,
                Some(&int8),
            );
            exact.insert(
                vector_index_key(OwnerType::Belief, owner_id),
                vector.to_vec(),
            );
        }
        (index, exact)
    }

    fn query<'a>(
        scope: &'a str,
        binary: &'a [u32],
        float: &'a [f32],
        exact: &'a HashMap<String, Vec<f32>>,
    ) -> SearchQuery<'a> {
        SearchQuery {
            scope_id: scope,
            embedder_id: "test@2:d",
            dim: float.len() as u32,
            query_binary: binary,
            query_float: float,
            query_int8: None,
            item_type: None,
            top_k: 8,
            shortlist_k: None,
            min_cosine: 0.0,
            exact: Some(exact),
        }
    }

    #[test]
    fn popcount_and_hamming_are_int_integer_exact() {
        assert_eq!(popcount32(0), 0);
        assert_eq!(popcount32(u32::MAX), 32);
        assert_eq!(popcount32(0b1011), 3);
        assert_eq!(hamming_distance(&[0b1011], &[0b0010]), 2);
        // A tail word missing on one side is treated as zero.
        assert_eq!(hamming_distance(&[u32::MAX], &[]), 0);
    }

    #[test]
    fn quantize_binary_matches_sign_packing() {
        let mut vector = vec![0.5f32; 40];
        vector[0] = -1.0;
        vector[31] = 0.0;
        vector[32] = 1.0;
        let binary = quantize_binary(&vector);
        assert_eq!(binary.len(), 2);
        assert_eq!(binary[0] & 1, 0);
        assert_eq!((binary[0] >> 30) & 1, 1);
        assert_eq!((binary[1] >> 7) & 1, 1);
        assert_eq!(binary[1] & 1, 1);
    }

    #[test]
    fn quantize_int8_clamps_and_scales() {
        let quantized = quantize_int8(&[0.0, 1.0, -1.0, 2.0]);
        assert_eq!(quantized, vec![0i8, 64, -64, 127]);
        assert_eq!(quantize_int8(&[0.0, 0.0]), vec![0, 0]);
    }

    #[test]
    fn cosine_is_one_for_parallel_and_zero_for_orthogonal() {
        assert!((cosine_f32(&[1.0, 0.0], &[2.0, 0.0]) - 1.0).abs() < 1e-6);
        assert!(cosine_f32(&[1.0, 0.0], &[0.0, 3.0]).abs() < 1e-6);
        assert_eq!(cosine_f32(&[1.0], &[1.0, 2.0]), 0.0);
        assert_eq!(cosine_i8(&[0, 0], &[0, 0]), 0.0);
    }

    #[test]
    fn shortlist_orders_by_distance_then_slot() {
        let rows: Vec<(&str, Vec<f32>)> = vec![
            ("bl_c", vec![1.0, 0.0, 0.0, 0.0]),
            ("bl_a", vec![1.0, 0.0, 0.0, 0.0]),
            ("bl_b", vec![-1.0, 0.0, 0.0, 0.0]),
        ];
        let borrowed: Vec<(&str, &[f32])> = rows
            .iter()
            .map(|(id, vector)| (*id, vector.as_slice()))
            .collect();
        let (index, exact) = index_with(&borrowed);
        let q_float = [1.0f32, 0.0, 0.0, 0.0];
        let q_binary = quantize_binary(&q_float);
        let mut search = query("sc_test", &q_binary, &q_float, &exact);
        search.min_cosine = -1.0;
        let result = index.search(&search);
        assert_eq!(result.scanned, 3);
        let ids: Vec<&str> = result
            .hits
            .iter()
            .map(|hit| hit.owner_id.as_str())
            .collect();
        assert_eq!(ids, vec!["bl_a", "bl_c", "bl_b"]);
        assert_eq!(result.hits[0].distance, 0);
        assert_eq!(result.hits[2].distance, 1);
    }

    #[test]
    fn scope_partitions_do_not_leak() {
        let vector = [1.0f32, 0.0, 0.0, 0.0];
        let binary = quantize_binary(&vector);
        let mut index = BinaryVectorIndex::new();
        index.upsert(
            OwnerType::Belief,
            "bl_one",
            "sc_a",
            "test@2:d",
            4,
            &binary,
            None,
        );
        let exact = HashMap::new();
        let result = index.search(&query("sc_b", &binary, &vector, &exact));
        assert_eq!(result.scanned, 0);
        assert_eq!(index.size(Some("sc_b"), None), 0);
        assert_eq!(index.size(Some("sc_a"), None), 1);
    }

    #[test]
    fn remove_compacts_and_evicts() {
        let ids: Vec<String> = (0..4).map(|index| format!("bl_{index}")).collect();
        let vectors: Vec<Vec<f32>> = (0..4)
            .map(|index| {
                let mut vector = vec![0f32; 8];
                vector[index] = 1.0;
                vector
            })
            .collect();
        let borrowed: Vec<(&str, &[f32])> = ids
            .iter()
            .zip(vectors.iter())
            .map(|(id, vector)| (id.as_str(), vector.as_slice()))
            .collect();
        let (mut index, _) = index_with(&borrowed);
        assert_eq!(index.size(None, None), 4);
        assert!(index.remove("bl_1"));
        assert!(!index.remove("bl_missing"));
        assert_eq!(index.size(None, None), 3);
        assert!(!index.has("bl_1"));
        assert!(index.has("bl_3"));
    }

    #[test]
    fn shortlist_cap_is_bounded_but_returns_top_k() {
        let rows: Vec<(String, Vec<f32>)> = (0..100)
            .map(|index| {
                let mut vector = vec![0f32; 32];
                vector[index % 32] = 1.0;
                (format!("bl_{index:03}"), vector)
            })
            .collect();
        let borrowed: Vec<(&str, &[f32])> = rows
            .iter()
            .map(|(id, vector)| (id.as_str(), vector.as_slice()))
            .collect();
        let (index, exact) = index_with(&borrowed);
        let q_float = vec![1f32; 32];
        let q_binary = quantize_binary(&q_float);
        let mut search = query("sc_test", &q_binary, &q_float, &exact);
        search.top_k = 5;
        search.shortlist_k = Some(10);
        let result = index.search(&search);
        assert_eq!(result.shortlisted, 10);
        assert_eq!(result.hits.len(), 5);
        assert_eq!(result.scanned, 100);
    }

    #[test]
    fn stage_two_cosine_overrides_binary_order() {
        // Both rows share the query's binary pattern (distance 0) but bl_far
        // is nearly orthogonal after rescaling. Binary quantization cannot see
        // magnitude; exact cosine must win, which is the point of stage 2.
        let rows: Vec<(&str, Vec<f32>)> = vec![
            ("bl_far", vec![1.0, 100.0, 0.0, 0.0]),
            ("bl_close", vec![1.0, 0.001, 0.0, 0.0]),
        ];
        let borrowed: Vec<(&str, &[f32])> = rows
            .iter()
            .map(|(id, vector)| (*id, vector.as_slice()))
            .collect();
        let (index, exact) = index_with(&borrowed);
        let q_float = [1.0f32, 0.001, 0.0, 0.0];
        let q_binary = quantize_binary(&q_float);
        let result = index.search(&query("sc_test", &q_binary, &q_float, &exact));
        assert_eq!(result.hits.len(), 2);
        assert_eq!(result.hits[0].owner_id, "bl_close");
        assert_eq!(result.hits[0].distance, result.hits[1].distance);
        assert!(result.hits[0].score > result.hits[1].score);
        assert!(result.hits[0].score > 0.99);
    }

    #[test]
    fn int8_rescore_is_used_without_exact_copy() {
        let vector = [1.0f32, 0.0, 0.0, 0.0];
        let binary = quantize_binary(&vector);
        let int8 = quantize_int8(&vector);
        let mut index = BinaryVectorIndex::new();
        index.upsert(
            OwnerType::Evidence,
            "ev_one",
            "sc_test",
            "test@2:d",
            4,
            &binary,
            Some(&int8),
        );
        let exact = HashMap::new();
        let query_int8 = quantize_int8(&vector);
        let mut search = query("sc_test", &binary, &vector, &exact);
        search.query_int8 = Some(&query_int8);
        let result = index.search(&search);
        assert_eq!(result.hits.len(), 1);
        assert!((result.hits[0].score - 1.0).abs() < 1e-6);
    }
}
