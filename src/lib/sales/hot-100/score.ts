export type ScoreBreakdown = { total: number; fit: number; intent: number };

export type ScoreInputs = {
  source: string | null;
  stagePosition: number | null;
  stageCount: number;
  ownerMatchesViewer: boolean;
  activityCountLast14d: number;
  daysSinceLastTouch: number | null;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sourceBonus(source: string | null): number {
  if (source === "Referral") return 30;
  if (source === "Check Availability") return 20;
  return 10;
}

/** Fit and intent, each 0 to 100, and their rounded average. */
export function scoreOf(inputs: ScoreInputs): ScoreBreakdown {
  const stageBonus =
    inputs.stageCount > 0 && inputs.stagePosition !== null
      ? Math.round((20 * inputs.stagePosition) / inputs.stageCount)
      : 0;
  const ownerBonus = inputs.ownerMatchesViewer ? 10 : 0;
  const fit = clamp(40 + sourceBonus(inputs.source) + stageBonus + ownerBonus, 0, 100);

  const recencyBonus =
    inputs.daysSinceLastTouch === null ? 0 : clamp(30 - inputs.daysSinceLastTouch * 2, 0, 30);
  const intent = clamp(40 + Math.min(30, inputs.activityCountLast14d * 3) + recencyBonus, 0, 100);

  return { total: Math.round((fit + intent) / 2), fit, intent };
}
