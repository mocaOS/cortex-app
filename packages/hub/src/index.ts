/**
 * `@mocaos/cortex-hub` public surface.
 *
 * `createTeamHub({ engine, signer })` returns a Web-Standard
 * `(Request) => Response` router plus a lazy `Bun.serve` daemon. Everything a
 * multi-tenant institutional deployment needs — scoped keys, OIDC binding,
 * Prometheus metrics, curator governance, GDPR erasure certificates, `/mcp`
 * and `/ui` — hangs off that one handler.
 */

export {
  DEFAULT_QPM,
  HubAuth,
  HubAuthError,
  RateLimiter,
  assertScopeAccess,
  hasRole,
  requireCurator,
  requireRole,
  scopeMatches,
  verifyJwt,
  type ApiKeyRecord,
  type HubAuthContext,
  type HubAuthOptions,
  type HubPrincipalKind,
  type HubRole,
  type JwtVerification,
  type JwtVerifierOptions,
  type MintedKey,
  type MintKeyInput,
} from "./auth.ts";

export {
  HubMetrics,
  PROMETHEUS_CONTENT_TYPE,
  parsePrometheus,
  type MetricsRenderOptions,
} from "./metrics.ts";

export {
  HubComplianceStore,
  RECEIPT_DEADLINE_HOURS_DEFAULT,
  createNegativeErasureReceipt,
  negativeErasureReceiptId,
  verifyNegativeErasureReceipt,
  type ErasureReceiptKind,
  type ErasureReplicaState,
  type ErasureReplicaStatus,
  type ErasureRequestManifest,
  type ErasureRequestRecord,
  type NegativeErasureReceipt,
  type NewNegativeErasureReceipt,
  type RegisteredReplica,
  type RegisterReplicaInput,
  type ReplicaStatus,
} from "./compliance.ts";

export {
  createTeamHub,
  verifyErasureCertificate,
  type ErasureCertificate,
  type ErasureCertificateBody,
  type ErasureManifestEntry,
  type ErasureReplicaSummaryEntry,
  type ErasureVerification,
  type TeamHub,
  type TeamHubOptions,
  type TeamHubRequestInfo,
} from "./hub.ts";
