/**
 * Dense query-centroid blending (query reformulation for the dense arm).
 *
 * A sparse PRF expansion (`buildRm3Expansion`) adds *terms*; a dense retriever
 * has no terms to add, only a vector. The cheapest dense analogue of RM3 is to
 * move the query vector toward the mean of the head it already retrieved:
 *
 *     q' = normalize(q + β · mean(centroid))
 *
 * where `mean(centroid)` is the scalar average of the centroid's components
 * and `β` defaults to a deliberately small `0.25`. Adding a uniform scalar
 * shifts the query toward the corpus's dominant (shared) direction, which is
 * what recovers a document that is on-topic but lexically far from the query.
 *
 * Two invariants keep this safe to call on every query:
 *
 * - **Fail closed.** A mismatched dimension, a non-finite component, an empty
 *   centroid, a zero-norm query or a zero-norm blend returns the *original*
 *   query vector with `applied: false`. The dense arm is never replaced by a
 *   degenerate vector, so a caller can blend unconditionally.
 * - **L2-normalized.** A successful blend is a unit vector in `Float32Array`,
 *   i.e. the same shape the dense retriever already compares with cosine.
 *
 * Pure and deterministic: no model, no socket, no clock, no randomness.
 */

export interface QueryCentroidBlendInput {
  /** The dense query embedding. */
  queryVector: Float32Array | readonly number[];
  /** The head centroid (one vector), typically the mean of the top-k vectors. */
  centroid: Float32Array | readonly number[];
  /** Blend weight; defaults to `0.25`, non-finite falls back to the default. */
  beta?: number;
}

export interface QueryCentroidBlendResult {
  /** Unit `Float32Array` when applied; the unchanged query vector otherwise. */
  vector: Float32Array;
  /** `true` only when the blend produced a finite, non-degenerate unit vector. */
  applied: boolean;
  /** Number of centroid components blended in; `0` whenever `applied` is false. */
  used: number;
  /** The resolved blend weight (default `0.25`, even on a fail-closed result). */
  beta: number;
}

/** Default blend weight: enough to nudge, never enough to replace the query. */
export const DEFAULT_CENTROID_BETA = 0.25;
/** Below this L2 norm a vector is numerically zero and unusable for cosine. */
const MIN_VECTOR_NORM = 1e-12;

function copyOf(vector: Float32Array | readonly number[]): Float32Array {
  return Float32Array.from(vector);
}

function allFinite(vector: Float32Array | readonly number[]): boolean {
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
  }
  return true;
}

function l2Norm(vector: Float32Array | readonly number[]): number {
  let sum = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum);
}

/**
 * Blends the query vector toward the scalar mean of a head centroid and
 * L2-normalizes the result.
 *
 * `q'[i] = q[i] + β · (Σ centroid[j] / |centroid|)`, then `q' / ‖q'‖`.
 *
 * Returns `applied: false` with the query vector unchanged (and `used: 0`) when:
 * `centroid.length < 1`, `queryVector.length` and `centroid.length` differ,
 * either vector contains a non-finite component, the query vector has zero
 * norm, the **centroid has zero norm** (`[0, 0, …]` carries no direction to
 * blend toward), or the blended vector has zero / non-finite norm. A `beta`
 * that is not a finite number falls back to `0.25`; a negative beta is used as
 * given (it moves the query away from the centroid).
 */
export function blendQueryCentroid(
  input: QueryCentroidBlendInput,
): QueryCentroidBlendResult {
  const beta =
    typeof input?.beta === "number" && Number.isFinite(input.beta)
      ? input.beta
      : DEFAULT_CENTROID_BETA;
  const queryVector = input?.queryVector as
    | Float32Array
    | readonly number[]
    | null
    | undefined;
  const centroid = input?.centroid as
    | Float32Array
    | readonly number[]
    | null
    | undefined;
  if (queryVector === undefined || queryVector === null) {
    return { vector: new Float32Array(0), applied: false, used: 0, beta };
  }
  const original = copyOf(queryVector);
  const unchanged = (): QueryCentroidBlendResult => ({
    vector: original,
    applied: false,
    used: 0,
    beta,
  });

  if (centroid === undefined || centroid === null) return unchanged();
  if (centroid.length < 1) return unchanged();
  if (queryVector.length !== centroid.length) return unchanged();
  if (!allFinite(queryVector) || !allFinite(centroid)) return unchanged();
  if (l2Norm(original) < MIN_VECTOR_NORM) return unchanged();
  // A zero-norm centroid has no mean direction: blending would return the query
  // unchanged and pretend a reformulation happened. Fail closed instead.
  if (l2Norm(centroid) < MIN_VECTOR_NORM) return unchanged();

  let sum = 0;
  for (let index = 0; index < centroid.length; index += 1) {
    sum += centroid[index] ?? 0;
  }
  const mean = sum / centroid.length;
  if (!Number.isFinite(mean)) return unchanged();

  const blended = new Float32Array(original.length);
  for (let index = 0; index < original.length; index += 1) {
    blended[index] = (original[index] ?? 0) + beta * mean;
  }
  const norm = l2Norm(blended);
  if (!Number.isFinite(norm) || norm < MIN_VECTOR_NORM) return unchanged();

  for (let index = 0; index < blended.length; index += 1) {
    blended[index] = (blended[index] ?? 0) / norm;
  }
  return { vector: blended, applied: true, used: centroid.length, beta };
}
