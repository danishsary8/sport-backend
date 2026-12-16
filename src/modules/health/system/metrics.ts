import {
  calculatePercentile,
  countLatencyThresholdBreaches,
  DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
  DEFAULT_METRICS_LIMIT,
  MAX_METRICS_LIMIT,
  MIN_METRICS_LIMIT,
  sanitizeLatencyThresholdMs,
  type HealthCheckSample,
  type LatencyMetricsSummary,
  type LatencyTrendPoint,
} from '../../../contracts/health.js';

export function formatUptimeDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const days = Math.floor(safeSeconds / 86400);
  const hours = Math.floor((safeSeconds % 86400) / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

export function calculateAvailabilityPercent(
  samples: readonly HealthCheckSample[],
): number {
  if (samples.length === 0) return 100;
  const healthyCount = samples.filter(
    (sample) =>
      sample.status === 'operational' && sample.databaseStatus === 'connected',
  ).length;
  return Number(((healthyCount / samples.length) * 100).toFixed(1));
}

export function sanitizeMetricsLimit(
  rawValue: number | string | null | undefined,
  fallback = DEFAULT_METRICS_LIMIT,
): number {
  const safeFallback = Math.min(
    MAX_METRICS_LIMIT,
    Math.max(MIN_METRICS_LIMIT, Math.round(fallback)),
  );
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return safeFallback;
  }
  const parsed =
    typeof rawValue === 'number' ? rawValue : Number(String(rawValue).trim());
  if (!Number.isFinite(parsed)) {
    return safeFallback;
  }
  return Math.min(
    MAX_METRICS_LIMIT,
    Math.max(MIN_METRICS_LIMIT, Math.round(parsed)),
  );
}

export function formatShortClockLabel(iso: string): string {
  const tIndex = iso.indexOf('T');
  if (tIndex !== -1 && iso.length >= tIndex + 9) {
    return iso.slice(tIndex + 1, tIndex + 9);
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return parsed.toISOString().slice(11, 19);
}

/**
 * Builds chronological Recharts-ready time-series points with rolling moving average
 * and threshold breach flags.
 */
export function buildLatencyTrendSeries(
  samples: readonly HealthCheckSample[],
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
  rollingWindow = 3,
): LatencyTrendPoint[] {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  const safeWindow = Math.max(1, Math.floor(rollingWindow));

  const ordered = samples
    .map((sample, originalIndex) => {
      const parsedTime = Date.parse(sample.checkedAt);
      return {
        sample,
        originalIndex,
        sortKey: Number.isNaN(parsedTime) ? originalIndex : parsedTime,
      };
    })
    .sort((a, b) =>
      a.sortKey !== b.sortKey
        ? a.sortKey - b.sortKey
        : a.originalIndex - b.originalIndex,
    )
    .map((item) => item.sample);

  const recentConnectedLatencies: number[] = [];

  return ordered.map((sample, idx) => {
    const isConnected =
      sample.databaseStatus === 'connected' &&
      sample.latencyMs !== null &&
      Number.isFinite(sample.latencyMs);
    const roundedLatency = isConnected
      ? Math.max(0, Math.round(sample.latencyMs as number))
      : null;

    if (roundedLatency !== null) {
      recentConnectedLatencies.push(roundedLatency);
      if (recentConnectedLatencies.length > safeWindow) {
        recentConnectedLatencies.shift();
      }
    }

    const rollingAvgMs =
      recentConnectedLatencies.length > 0
        ? Math.round(
            recentConnectedLatencies.reduce((sum, val) => sum + val, 0) /
              recentConnectedLatencies.length,
          )
        : null;

    return {
      index: idx + 1,
      checkedAt: sample.checkedAt,
      timeLabel: formatShortClockLabel(sample.checkedAt),
      latencyMs: roundedLatency,
      rollingAvgMs,
      databaseStatus: sample.databaseStatus,
      status: sample.status,
      exceedsThreshold:
        roundedLatency !== null && roundedLatency > safeThreshold,
    };
  });
}

export function summarizeLatencyMetrics(
  samples: readonly HealthCheckSample[],
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
): LatencyMetricsSummary {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  const connectedLatencies = samples
    .filter(
      (sample) =>
        sample.databaseStatus === 'connected' &&
        sample.latencyMs !== null &&
        Number.isFinite(sample.latencyMs),
    )
    .map((sample) => Math.max(0, Math.round(sample.latencyMs as number)));

  const connectedCount = samples.filter(
    (sample) => sample.databaseStatus === 'connected',
  ).length;
  const disconnectedCount = samples.length - connectedCount;

  const latest = samples.length > 0 ? samples[samples.length - 1] : null;
  const currentMs =
    latest &&
    latest.databaseStatus === 'connected' &&
    latest.latencyMs !== null &&
    Number.isFinite(latest.latencyMs)
      ? Math.max(0, Math.round(latest.latencyMs))
      : null;

  const averageMs =
    connectedLatencies.length > 0
      ? Math.round(
          connectedLatencies.reduce((sum, val) => sum + val, 0) /
            connectedLatencies.length,
        )
      : null;
  const minMs =
    connectedLatencies.length > 0 ? Math.min(...connectedLatencies) : null;
  const maxMs =
    connectedLatencies.length > 0 ? Math.max(...connectedLatencies) : null;
  const p95Ms = calculatePercentile(connectedLatencies, 95);

  return {
    sampleCount: samples.length,
    connectedCount,
    disconnectedCount,
    currentMs,
    averageMs,
    minMs,
    maxMs,
    p95Ms,
    thresholdBreaches: countLatencyThresholdBreaches(samples, safeThreshold),
    availabilityPercent: calculateAvailabilityPercent(samples),
  };
}
