/**
 * Block position within the generated year plan.
 *
 * The single source of truth for "Block X of Y" anywhere in the app: Home,
 * Track and Current Block must all read the plan itself (14 blocks across 7
 * phases for the standard templates), never a hardcoded count — the legacy
 * 13-block constants in calculations.ts predate the generator and disagree
 * with it.
 */
export interface PlanBlockInfo {
  blockNum: number;
  blockStart: number;
  blockEnd: number;
  blockLen: number;
  weekInBlk: number;
  progress: number;
  blockName: string;
  phaseName: string;
  totalBlocks: number;
}

export function getPlanBlockInfo(currentWeek: number, yearPlan: any): PlanBlockInfo | null {
  const phases = yearPlan?.phases;
  if (!Array.isArray(phases) || phases.length === 0) return null;
  let total = 0;
  let found: any = null;
  for (const ph of phases) {
    for (const blk of (ph.blocks || [])) {
      total += 1;
      const weekNums = (blk.weeks || [])
        .map((w: any) => Number(w.weekNumber))
        .filter((n: number) => Number.isFinite(n) && n > 0);
      if (weekNums.length === 0) continue;
      const start = Math.min(...weekNums);
      const end   = Math.max(...weekNums);
      if (!found && currentWeek >= start && currentWeek <= end) {
        found = {
          blockNum:   total,
          blockStart: start,
          blockEnd:   end,
          blockLen:   end - start + 1,
          weekInBlk:  currentWeek - start + 1,
          progress:   (currentWeek - start + 1) / (end - start + 1),
          blockName:  blk.blockName || '',
          phaseName:  ph.phaseName || '',
        };
      }
    }
  }
  if (!found || total === 0) return null;
  return { ...found, totalBlocks: total };
}
