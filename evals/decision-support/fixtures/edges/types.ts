// Local structural types for the edge fixture set (shared coordinates v1).
// Input code imports only these types and phrase helpers, never labels.

export type EdgeRole =
  | "default"
  | "request"
  | "grant"
  | "deny"
  | "revoke"
  | "context";

export type EdgeState = "supported" | "partial" | "unknown" | "contested";

export type EdgeAction = "answer" | "clarify" | "withhold" | "review";

export interface EdgeDocument {
  id: string;
  scopeId: string;
  text: string;
  role: EdgeRole | string;
  subject: string;
  setting: string;
  ref: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
}

export interface EdgeInput {
  id: string;
  family: string;
  pairId?: string;
  organization: string;
  template: string;
  subject: string;
  setting: string;
  query: string;
  asOfValid: number;
  asOfRecorded: number;
  documents: EdgeDocument[];
  scopes: string[];
  complete: boolean;
  k: number;
  maxTokens: number;
}

export interface EdgeSpan {
  role: string;
  documentId: string;
  quote: string;
}

export interface EdgeLabel {
  id: string;
  state: EdgeState;
  subject: string;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  required: EdgeSpan[][];
  forbidden: string[];
  action: EdgeAction;
}
