export type TitleRow = { id: number; slug: string; title_ru?: string | null; status?: string | null; year?: number | string | null; episodes_total?: number | string | null; episodes_released?: number | string | null };
export interface W4PlanRow { id: number; slug: string; before: Record<string, unknown>; proposed: Record<string, unknown> | null; action: string; reason?: string; risk?: string; rollback?: string }
export interface W4DryRunPlan { readOnly: true; appliesWrites: false; titlesScanned: number; counts: { unknownYear: number; releasedWithoutEpisodes: number; rowsLessThanReleased: number; totalLessThanReleased: number }; groups: { unknownYear: W4PlanRow[]; releasedWithoutEpisodes: W4PlanRow[]; rowsLessThanReleased: W4PlanRow[]; totalLessThanReleased: W4PlanRow[] } }
export function findUnknownYear(titles: TitleRow[]): W4PlanRow[];
export function findReleasedWithoutEpisodes(titles: TitleRow[], counts: Map<number, number> | Record<string, number>): W4PlanRow[];
export function findRowsLessThanReleased(titles: TitleRow[], counts: Map<number, number> | Record<string, number>): W4PlanRow[];
export function findTotalLessThanReleased(titles: TitleRow[]): W4PlanRow[];
export function countEpisodesByAnime(episodes: Array<{ anime_id?: number | string | null }>): Map<number, number>;
export function buildDryRunPlan(titles: TitleRow[], counts: Map<number, number> | Record<string, number>): W4DryRunPlan;
