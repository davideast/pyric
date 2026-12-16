export interface SoakSample {
  timestamp: number;
  uptimeSeconds: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  writesTotal: number;
  storageMbTotal: number;
  authTotal: number;
}

export interface SoakCeilings {
  minSamples: number;
  maxRssMb: number;
  maxPlateauHeapMb: number;
  maxPeakHeapMb: number;
  maxRetainedSlopeMbPerHour: number;
}

export const DEFAULT_SOAK_CEILINGS: SoakCeilings = {
  minSamples: 4,
  maxRssMb: 400,
  maxPlateauHeapMb: 60,
  maxPeakHeapMb: 75,
  maxRetainedSlopeMbPerHour: 5,
};

export interface SoakCheckResult {
  name: string;
  passed: boolean;
  actual: number;
  limit: number;
  comparator: '<' | '<=' | '>=' | '>';
  message: string;
}

export interface SoakVerdict {
  passed: boolean;
  ceilings: SoakCeilings;
  measured: {
    sampleCount: number;
    peakRssMb: number;
    finalRssMb: number;
    peakHeapMb: number;
    finalHeapMb: number;
    secondHalfMedianHeapMb: number;
    secondHalfMeanHeapMb: number;
    secondHalfHeapVariationMb: number;
    secondHalfSlopeMbPerHour: number;
    secondHalfSpanSeconds: number;
  };
  checks: SoakCheckResult[];
  failures: string[];
}

export interface SoakSummary {
  durationMinutes: number;
  totalSamples: number;
  initialRssMb: number;
  initialHeapMb: number;
  peakRssMb: number;
  peakHeapMb: number;
  finalRssMb: number;
  finalHeapMb: number;
  secondHalfMedianHeapMb: number;
  secondHalfHeapVariationMb: number;
  secondHalfSlopeMbPerHour: number;
  totalWrites: number;
  totalStorageMb: number;
  totalAuthOps: number;
}

export interface SoakReport {
  summary: SoakSummary;
  verdict: SoakVerdict;
  samples: SoakSample[];
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Compute Theil-Sen median slope in MiB/hr across pairs with positive time delta. */
export function computeTheilSenSlopeMbPerHour(samples: readonly SoakSample[]): {
  slopeMbPerHour: number;
  spanSeconds: number;
  positivePairs: number;
} {
  if (samples.length < 2) {
    return { slopeMbPerHour: 0, spanSeconds: 0, positivePairs: 0 };
  }
  const slopes: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const dtSeconds = samples[j].uptimeSeconds - samples[i].uptimeSeconds;
      if (dtSeconds > 0) {
        slopes.push(((samples[j].heapUsedMb - samples[i].heapUsedMb) / dtSeconds) * 3600);
      }
    }
  }
  const spanSeconds = samples[samples.length - 1].uptimeSeconds - samples[0].uptimeSeconds;
  return {
    slopeMbPerHour: slopes.length > 0 ? roundToTenth(median(slopes)) : 0,
    spanSeconds: roundToTenth(spanSeconds),
    positivePairs: slopes.length,
  };
}

/** Fail closed unless sample count, duration, RSS, heap plateau, peak heap, and slope pass. */
export function evaluateSoakVerdict(
  samples: readonly SoakSample[],
  overrides: Partial<SoakCeilings> = {},
): SoakVerdict {
  const ceilings: SoakCeilings = { ...DEFAULT_SOAK_CEILINGS, ...overrides };
  if (samples.length === 0) {
    const emptyCheck: SoakCheckResult = {
      name: 'sample-count',
      passed: false,
      actual: 0,
      limit: ceilings.minSamples,
      comparator: '>=',
      message: `Collected 0 samples; require at least ${ceilings.minSamples} samples to verify memory ceilings.`,
    };
    return {
      passed: false,
      ceilings,
      measured: {
        sampleCount: 0,
        peakRssMb: 0,
        finalRssMb: 0,
        peakHeapMb: 0,
        finalHeapMb: 0,
        secondHalfMedianHeapMb: 0,
        secondHalfMeanHeapMb: 0,
        secondHalfHeapVariationMb: 0,
        secondHalfSlopeMbPerHour: 0,
        secondHalfSpanSeconds: 0,
      },
      checks: [emptyCheck],
      failures: [`${emptyCheck.name}: ${emptyCheck.message}`],
    };
  }

  const peakRssMb = Math.max(...samples.map((s) => s.rssMb));
  const peakHeapMb = Math.max(...samples.map((s) => s.heapUsedMb));
  const finalSample = samples[samples.length - 1];
  const halfIdx = Math.floor(samples.length / 2);
  const secondHalf = samples.slice(halfIdx);
  const secondHalfHeaps = secondHalf.map((s) => s.heapUsedMb);
  const secondHalfMedianHeapMb = roundToTenth(median(secondHalfHeaps));
  const secondHalfMeanHeapMb = roundToTenth(
    secondHalfHeaps.reduce((acc, value) => acc + value, 0) / secondHalfHeaps.length,
  );
  const secondHalfHeapVariationMb = roundToTenth(
    Math.max(...secondHalfHeaps) - Math.min(...secondHalfHeaps),
  );
  const slopeStats = computeTheilSenSlopeMbPerHour(secondHalf);

  const checks: SoakCheckResult[] = [
    {
      name: 'sample-count',
      passed: samples.length >= ceilings.minSamples,
      actual: samples.length,
      limit: ceilings.minSamples,
      comparator: '>=',
      message: `Collected ${samples.length} sample(s) (minimum ${ceilings.minSamples}).`,
    },
    {
      name: 'positive-duration',
      passed: slopeStats.positivePairs > 0 && slopeStats.spanSeconds > 0,
      actual: slopeStats.spanSeconds,
      limit: 0,
      comparator: '>',
      message: `Second-half sample span is ${slopeStats.spanSeconds}s (must be > 0s).`,
    },
    {
      name: 'rss-ceiling',
      passed: peakRssMb < ceilings.maxRssMb,
      actual: peakRssMb,
      limit: ceilings.maxRssMb,
      comparator: '<',
      message: `Peak RSS ${peakRssMb.toFixed(1)} MiB (limit < ${ceilings.maxRssMb.toFixed(1)} MiB).`,
    },
    {
      name: 'plateau-heap-ceiling',
      passed: secondHalfMedianHeapMb <= ceilings.maxPlateauHeapMb,
      actual: secondHalfMedianHeapMb,
      limit: ceilings.maxPlateauHeapMb,
      comparator: '<=',
      message: `Second-half median heap ${secondHalfMedianHeapMb.toFixed(1)} MiB (limit <= ${ceilings.maxPlateauHeapMb.toFixed(1)} MiB).`,
    },
    {
      name: 'final-heap-ceiling',
      passed: finalSample.heapUsedMb <= ceilings.maxPlateauHeapMb,
      actual: finalSample.heapUsedMb,
      limit: ceilings.maxPlateauHeapMb,
      comparator: '<=',
      message: `Final collected heap ${finalSample.heapUsedMb.toFixed(1)} MiB (limit <= ${ceilings.maxPlateauHeapMb.toFixed(1)} MiB).`,
    },
    {
      name: 'peak-heap-ceiling',
      passed: peakHeapMb <= ceilings.maxPeakHeapMb,
      actual: peakHeapMb,
      limit: ceilings.maxPeakHeapMb,
      comparator: '<=',
      message: `Peak heap ${peakHeapMb.toFixed(1)} MiB (limit <= ${ceilings.maxPeakHeapMb.toFixed(1)} MiB).`,
    },
    {
      name: 'heap-growth-slope',
      passed: slopeStats.slopeMbPerHour <= ceilings.maxRetainedSlopeMbPerHour,
      actual: slopeStats.slopeMbPerHour,
      limit: ceilings.maxRetainedSlopeMbPerHour,
      comparator: '<=',
      message: `Second-half retained heap slope ${slopeStats.slopeMbPerHour.toFixed(1)} MiB/hr (limit <= ${ceilings.maxRetainedSlopeMbPerHour.toFixed(1)} MiB/hr).`,
    },
  ];

  const failures = checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.message}`);
  return {
    passed: failures.length === 0,
    ceilings,
    measured: {
      sampleCount: samples.length,
      peakRssMb,
      finalRssMb: finalSample.rssMb,
      peakHeapMb,
      finalHeapMb: finalSample.heapUsedMb,
      secondHalfMedianHeapMb,
      secondHalfMeanHeapMb,
      secondHalfHeapVariationMb,
      secondHalfSlopeMbPerHour: slopeStats.slopeMbPerHour,
      secondHalfSpanSeconds: slopeStats.spanSeconds,
    },
    checks,
    failures,
  };
}

export function summarizeAndEvaluateSoak(
  samples: SoakSample[],
  durationSeconds: number,
  ceilings: Partial<SoakCeilings> = {},
): SoakReport {
  const verdict = evaluateSoakVerdict(samples, ceilings);
  const initial = samples[0];
  const finalSample = samples[samples.length - 1];
  const summary: SoakSummary = {
    durationMinutes: durationSeconds / 60,
    totalSamples: samples.length,
    initialRssMb: initial?.rssMb ?? 0,
    initialHeapMb: initial?.heapUsedMb ?? 0,
    peakRssMb: verdict.measured.peakRssMb,
    peakHeapMb: verdict.measured.peakHeapMb,
    finalRssMb: verdict.measured.finalRssMb,
    finalHeapMb: verdict.measured.finalHeapMb,
    secondHalfMedianHeapMb: verdict.measured.secondHalfMedianHeapMb,
    secondHalfHeapVariationMb: verdict.measured.secondHalfHeapVariationMb,
    secondHalfSlopeMbPerHour: verdict.measured.secondHalfSlopeMbPerHour,
    totalWrites: finalSample?.writesTotal ?? 0,
    totalStorageMb: finalSample?.storageMbTotal ?? 0,
    totalAuthOps: finalSample?.authTotal ?? 0,
  };
  return { summary, verdict, samples };
}

export function extractSamplesFromReport(raw: unknown): SoakSample[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { samples?: unknown }).samples)) {
    throw new Error('Invalid soak report JSON: expected top-level "samples" array.');
  }
  const rows = (raw as { samples: unknown[] }).samples;
  return rows.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid soak sample at index ${idx}: expected object.`);
    }
    const s = entry as Record<string, unknown>;
    const requiredFields = ['uptimeSeconds', 'rssMb', 'heapUsedMb'] as const;
    for (const field of requiredFields) {
      if (typeof s[field] !== 'number' || !Number.isFinite(s[field])) {
        throw new Error(`Invalid soak sample at index ${idx}: "${field}" must be a finite number.`);
      }
    }
    return {
      timestamp: typeof s.timestamp === 'number' && Number.isFinite(s.timestamp) ? s.timestamp : idx,
      uptimeSeconds: s.uptimeSeconds as number,
      rssMb: s.rssMb as number,
      heapUsedMb: s.heapUsedMb as number,
      heapTotalMb: typeof s.heapTotalMb === 'number' && Number.isFinite(s.heapTotalMb) ? s.heapTotalMb : 0,
      writesTotal: typeof s.writesTotal === 'number' && Number.isFinite(s.writesTotal) ? s.writesTotal : 0,
      storageMbTotal: typeof s.storageMbTotal === 'number' && Number.isFinite(s.storageMbTotal) ? s.storageMbTotal : 0,
      authTotal: typeof s.authTotal === 'number' && Number.isFinite(s.authTotal) ? s.authTotal : 0,
    };
  });
}
