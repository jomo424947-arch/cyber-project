import type { RoundingMode, SessionModeSummary, SessionTimeSegment } from '../types';

export function roundCurrency(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

/**
 * Mirrors server `calculateNearestFiveRounding` using integer cents so client preview
 * matches the server calculation with zero floating-point drift.
 */
export function calculateNearestFiveRounding(
  amount: number,
  mode: RoundingMode
): { roundedAmount: number; roundingDelta: number; isAlreadyMultipleOfFive: boolean } {
  const safeAmount = Math.max(0, roundCurrency(Number(amount) || 0));
  const cents = Math.round(safeAmount * 100);
  const stepCents = 500; // 5.00 EGP
  const isAlreadyMultipleOfFive = cents % stepCents === 0;

  if (mode === 'none' || cents === 0) {
    return {
      roundedAmount: cents / 100,
      roundingDelta: 0,
      isAlreadyMultipleOfFive,
    };
  }

  const roundedCents =
    mode === 'down'
      ? Math.floor(cents / stepCents) * stepCents
      : Math.ceil(cents / stepCents) * stepCents;

  return {
    roundedAmount: roundedCents / 100,
    roundingDelta: (roundedCents - cents) / 100,
    isAlreadyMultipleOfFive,
  };
}

/**
 * Aggregates ordered play segments by play_mode (single vs multiplayer) using exact integer cents.
 */
export function summarizeSegmentsByMode(segments: SessionTimeSegment[]): SessionModeSummary {
  let singleMinutes = 0;
  let singleCents = 0;
  let singleCount = 0;
  let multiMinutes = 0;
  let multiCents = 0;
  let multiCount = 0;

  for (const seg of segments) {
    const mins = Math.max(0, Math.round(Number(seg.minutes || 0)));
    const cents = Math.round(Number(seg.cost || 0) * 100);
    if (seg.play_mode === 'multiplayer') {
      multiMinutes += mins;
      multiCents += cents;
      multiCount += 1;
    } else {
      singleMinutes += mins;
      singleCents += cents;
      singleCount += 1;
    }
  }

  return {
    single: { minutes: singleMinutes, cost: singleCents / 100, segments_count: singleCount },
    multiplayer: { minutes: multiMinutes, cost: multiCents / 100, segments_count: multiCount },
  };
}
