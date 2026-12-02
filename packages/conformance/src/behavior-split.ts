import type { OracleTier } from '../observations/load.ts';
import type { CompatibilityRow } from '../registry/types.ts';

type BehaviorEvidenceRow = Pick<
  CompatibilityRow,
  'status' | 'automation' | 'oracleObservations' | 'risk'
>;

export type OracleTierLookup = ReadonlyMap<string, OracleTier>;

interface ConformingEvidenceSplit {
  conforms: number;
  captureProven: number;
  liveCaptureProven: number;
  offlineCaptureVerified: number;
  selfTested: number;
}

export function isCaptureProvenRow(row: BehaviorEvidenceRow): boolean {
  return (
    row.status === 'conforms' &&
    row.automation === 'oracle-backed' &&
    row.oracleObservations.length > 0 &&
    !row.risk.includes('cited-not-replayed')
  );
}

/** Whether a conforming oracle-backed row cites at least one `live-firebase-backend` observation. */
export function isLiveCaptureProvenRow(
  row: BehaviorEvidenceRow,
  tierByObservation?: OracleTierLookup,
): boolean {
  if (!isCaptureProvenRow(row)) return false;
  if (tierByObservation === undefined) return true;
  return row.oracleObservations.some(
    (name) => tierByObservation.get(name) === 'live-firebase-backend',
  );
}

/** Whether a conforming oracle-backed row is backed exclusively by offline-sdk-bundle / wire-loopback captures. */
export function isOfflineCaptureVerifiedRow(
  row: BehaviorEvidenceRow,
  tierByObservation?: OracleTierLookup,
): boolean {
  if (!isCaptureProvenRow(row) || tierByObservation === undefined) return false;
  return !isLiveCaptureProvenRow(row, tierByObservation);
}

export function isSelfTestedOnlyRow(row: BehaviorEvidenceRow): boolean {
  return row.status === 'conforms' && !isCaptureProvenRow(row);
}

export function splitConformingRows(
  rows: readonly BehaviorEvidenceRow[],
  tierByObservation?: OracleTierLookup,
): ConformingEvidenceSplit {
  let captureProven = 0;
  let liveCaptureProven = 0;
  let offlineCaptureVerified = 0;
  let selfTested = 0;
  for (const row of rows) {
    if (isCaptureProvenRow(row)) {
      captureProven += 1;
      if (isLiveCaptureProvenRow(row, tierByObservation)) liveCaptureProven += 1;
      else offlineCaptureVerified += 1;
    } else if (isSelfTestedOnlyRow(row)) {
      selfTested += 1;
    }
  }
  return {
    conforms: captureProven + selfTested,
    captureProven,
    liveCaptureProven,
    offlineCaptureVerified,
    selfTested,
  };
}

export function formatPageBehaviorNote(rows: readonly BehaviorEvidenceRow[]): string {
  const { captureProven, selfTested } = splitConformingRows(rows);
  const total = rows.length;
  return `Behavior rows: ${captureProven} of ${total} proven by a Firebase capture; ${selfTested} of ${total} pass Pyric's own tests only.`;
}

export function formatScoreboardBehaviorBasis(rows: readonly BehaviorEvidenceRow[]): string {
  const { captureProven, selfTested } = splitConformingRows(rows);
  const total = rows.length;
  return `${captureProven} of ${total} proven by a Firebase capture; ${selfTested} of ${total} pass Pyric's own tests only`;
}

function formatConformingFidelityQualifier(
  liveCaptureProven: number,
  selfTested: number,
  offlineCaptureVerified: number,
): string {
  const parts: string[] = [];
  if (liveCaptureProven > 0) parts.push(`${liveCaptureProven} proven by a Firebase capture`);
  if (offlineCaptureVerified > 0) {
    parts.push(
      `${offlineCaptureVerified} verified against offline SDK bundle (not tested against live Firebase)`,
    );
  }
  if (selfTested > 0) parts.push(`${selfTested} passing Pyric's own tests only`);
  if (parts.length > 1) return parts.join(', ');
  if (offlineCaptureVerified > 0) {
    return 'verified against offline SDK bundle (not tested against live Firebase)';
  }
  if (selfTested > 0) {
    return "passes Pyric's own tests only";
  }
  return 'proven by a Firebase capture';
}

export function formatFidelityClause(
  fidelity: string,
  liveCaptureProven: number,
  selfTested: number,
  offlineCaptureVerified = 0,
): string {
  if (fidelity === 'not-applicable') return 'has no applicable behavior claim';
  if (fidelity === 'conforms') {
    return `has conforms fidelity (${formatConformingFidelityQualifier(liveCaptureProven, selfTested, offlineCaptureVerified)})`;
  }
  return `has ${fidelity} fidelity`;
}
