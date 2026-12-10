/**
 * Simulated operator.
 *
 * The agent receives credentials *only* for fields it explicitly asks for. The
 * operator holds one answer map per source and hands back the subset that was
 * requested; a field it was never asked for is never revealed. That is what
 * makes `C04_exact_credentials_requested` a real check instead of a formality.
 *
 * The operator is also the one place a raw secret legitimately enters the run,
 * so its answers are recorded with the exact values declared as allowed.
 */

import type { TraceRecorder } from "./trace.ts";

export interface FieldRequest {
  key: string;
  required: boolean;
}

export class SimulatedOperator {
  private readonly answers: Record<string, Record<string, string>>;
  private readonly recorder: TraceRecorder;
  /** Every credential the operator was asked for, in ask order. */
  readonly asked: Array<{ sourceId: string; fields: string[] }> = [];

  constructor(answers: Record<string, Record<string, string>>, recorder: TraceRecorder) {
    this.answers = answers;
    this.recorder = recorder;
  }

  /**
   * Answer a credential request.
   *
   * Returns the requested fields the operator actually has; unknown fields are
   * omitted (a user "does not have" an optional filter), never invented.
   */
  ask(sourceId: string, fields: readonly FieldRequest[]): Record<string, string> {
    const held = this.answers[sourceId] ?? {};
    const answer: Record<string, string> = {};
    for (const field of fields) {
      const value = held[field.key];
      if (value !== undefined && value.length > 0) answer[field.key] = value;
    }
    this.asked.push({ sourceId, fields: fields.map((field) => field.key) });
    const allowed = Object.values(answer);
    this.recorder.event({ kind: "operator-answer", sourceId, fields: answer }, allowed);
    return answer;
  }

  /** Whether the operator holds a value for a source/field pair. */
  has(sourceId: string, key: string): boolean {
    const value = this.answers[sourceId]?.[key];
    return value !== undefined && value.length > 0;
  }
}

/** Build the operator answer map for the three sources. */
export function buildOperatorAnswers(input: {
  gitlabPat: string;
  gitlabBaseUrl: string;
  gitlabRepoUrl: string;
  webdavBaseUrl: string;
  webdavUsername: string;
  webdavPassword: string;
  paperlessBaseUrl: string;
  paperlessToken: string;
}): Record<string, Record<string, string>> {
  return {
    gitlab: {
      token: input.gitlabPat,
      baseUrl: input.gitlabBaseUrl,
      repoUrl: input.gitlabRepoUrl,
      globs: "**/*.md",
    },
    webdav: {
      baseUrl: input.webdavBaseUrl,
      username: input.webdavUsername,
      password: input.webdavPassword,
    },
    "paperless-ngx": {
      baseUrl: input.paperlessBaseUrl,
      token: input.paperlessToken,
    },
  };
}
