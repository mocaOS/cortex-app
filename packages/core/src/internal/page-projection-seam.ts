/**
 * Strictly internal knowledge-page section projection seam.
 *
 * Centralizes managed/manual section metadata classification, canonical
 * `page:<slug>#<sectionKey>` claim parsing, maintained-question section status
 * lookup and the live page section overlay. Pure synchronous in-memory logic:
 * no imports from engine/knowledge-pages, no SQL, no async work.
 */

export interface PageSectionMetadataLike {
  pageOrigin?: unknown;
  pageManaged?: unknown;
  sectionKey?: unknown;
}

export interface PageClaimBeliefLike {
  claimKey: string;
  metadata?: Record<string, unknown> | null;
}

export interface MaintainedQuestionSectionLike {
  sectionKey: string;
  status: string;
  text?: unknown;
}

export interface MaintainedQuestionViewLike {
  sections: readonly MaintainedQuestionSectionLike[];
}

export interface ProjectablePageSectionLike {
  beliefId: string;
  sectionKey: string;
  body: string;
}

export function isManagedPageSectionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  if (metadata === null || metadata === undefined) return false;
  return metadata["pageOrigin"] === "managed" || metadata["pageManaged"] === true;
}

export function isManualPageSectionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  if (metadata === null || metadata === undefined) return false;
  return metadata["pageOrigin"] === "manual";
}

export function managedSectionRefFromPageClaim(
  claimKey: string,
  metadata: Record<string, unknown> | null | undefined,
): { slug: string; sectionKey: string } | undefined {
  if (typeof claimKey !== "string" || !claimKey.startsWith("page:")) return undefined;
  const suffix = claimKey.slice("page:".length);
  const hash = suffix.indexOf("#");
  if (hash <= 0) return undefined;
  const rawSectionKey = metadata?.["sectionKey"];
  const sectionKey =
    typeof rawSectionKey === "string" && rawSectionKey.length > 0
      ? rawSectionKey
      : suffix.slice(hash + 1);
  return { slug: suffix.slice(0, hash), sectionKey };
}

export function managedSectionRefOfBelief(
  belief: PageClaimBeliefLike,
): { slug: string; sectionKey: string } | undefined {
  if (!isManagedPageSectionMetadata(belief.metadata)) return undefined;
  return managedSectionRefFromPageClaim(belief.claimKey, belief.metadata);
}

export function isManagedPageSelectorRow(
  claimKey: string,
  metadataJson: string | null,
): boolean {
  if (claimKey.startsWith("page:")) return true;
  if (!metadataJson) return false;
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const meta = parsed as Record<string, unknown>;
    return isManagedPageSectionMetadata(meta);
  } catch {
    return false;
  }
}

export function questionSectionStatusInView(
  view: MaintainedQuestionViewLike | null | undefined,
  sectionKey: string,
): string | undefined {
  return view?.sections.find((entry) => entry.sectionKey === sectionKey)?.status;
}

export function questionSectionIsActive(
  view: MaintainedQuestionViewLike | null | undefined,
  sectionKey: string,
): boolean {
  return questionSectionStatusInView(view, sectionKey) === "active";
}

export function projectLivePageSections<S extends ProjectablePageSectionLike>(
  page: { sections: readonly S[] },
  managedSectionBeliefIds: ReadonlySet<string>,
  question: MaintainedQuestionViewLike,
): S[] {
  const active = new Map<string, string>();
  for (const section of question.sections) {
    if (section.status === "active" && typeof section.text === "string") {
      active.set(section.sectionKey, section.text);
    }
  }
  const sections: S[] = [];
  for (const section of page.sections) {
    if (!managedSectionBeliefIds.has(section.beliefId)) {
      sections.push(section);
      continue;
    }
    const activeText = active.get(section.sectionKey);
    if (activeText === undefined) continue;
    sections.push(
      activeText === section.body ? section : ({ ...section, body: activeText } as S),
    );
  }
  return sections;
}
