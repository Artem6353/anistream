export type LegacyAniListWork = Record<string, unknown> & { id?: string; canonical_key: string; media_type?: string | null };
export type LegacyAniListCatalogRow = { anilist_id?: number | string | null; slug?: string | null; title_ru?: string | null; year?: number | string | null; format?: string | null; status?: string | null };
export interface LegacyAniListReviewItem {
  work_id: string | null; current_key: string; anilist_id: number; media_type: string | null; part_kind: string | null;
  title_primary: string | null; title_original: string | null; source_url: string | null;
  metadata_status: string | null; publication_review_status: string | null; first_seen_at: string | null;
  has_external_ids: boolean; has_dedup_review: boolean; proposed_key: string | null;
  duplicate_of_typed_work: { id: string | null; canonical_key: string; title_primary: string | null } | null;
  catalog_match: { slug: string | null; title_ru: string | null; year: number | string | null; format: string | null; status: string | null } | null;
  action: "manual-merge-review" | "manual-rekey-review" | "manual-review";
  auto_merge: false; proposed: { canonical_key: string } | null; risk: string; rollback: string;
  requires_backup: true; requires_owner_approval: true;
}
export interface LegacyAniListReview {
  readOnly: true; appliesWrites: false; worksScanned: number;
  counts: { totalWorks: number; legacyAniList: number; typedAniList: number; rekeyCandidates: number; mergeCandidates: number; unknownMediaType: number; catalogMatches: number; catalogMissing: number; withExternalIds: number; withDedupReview: number; byFamily: { anime: number; manga: number; unknown: number } };
  items: LegacyAniListReviewItem[];
}
export function parseLegacyAniListKey(key: unknown): { id: number } | null;
export function parseTypedAniListKey(key: unknown): { family: "anime" | "manga"; id: number } | null;
export function proposedTypedAniListKey(work: { canonical_key?: unknown; media_type?: unknown }): string | null;
export function buildLegacyAniListReview(snapshot: { works?: LegacyAniListWork[]; catalog?: LegacyAniListCatalogRow[] }): LegacyAniListReview;
