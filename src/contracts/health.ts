// Browser-safe health contract. Keep this module independent of server and UI imports.
// The storefront generates a checked-in copy for standalone builds.
export type ServiceStatus = 'operational' | 'degraded' | 'offline';
export type DatabaseConnectionStatus = 'connected' | 'disconnected';

export interface HealthCheckSample {
  checkedAt: string;
  status: ServiceStatus;
  databaseStatus: DatabaseConnectionStatus;
  latencyMs: number | null;
  message?: string;
}

export interface ConnectionAttemptLogEntry {
  sequenceNumber: number;
  checkedAt: string;
  status: ServiceStatus;
  databaseStatus: DatabaseConnectionStatus;
  latencyMs: number | null;
  message: string;
  isLatest: boolean;
}

export interface DatabaseHealthDetails {
  engine: string;
  status: DatabaseConnectionStatus;
  latencyMs: number | null;
  pool: {
    total: number;
    idle: number;
    waiting: number;
  };
  message: string;
}

export interface RuntimeHealthDetails {
  nodeVersion: string;
  memoryRssMb: number;
  heapUsedMb: number;
}

export interface SystemHealthSnapshot {
  service: string;
  overallStatus: ServiceStatus;
  checkedAt: string;
  startedAt: string;
  uptimeSeconds: number;
  uptimeFormatted: string;
  availabilityPercent: number;
  database: DatabaseHealthDetails;
  runtime: RuntimeHealthDetails;
  recentChecks: HealthCheckSample[];
  uptime24h?: Uptime24hSeries;
  hourlyLatency?: HourlyLatencySeries;
  hourlyLatencyHistogram?: LatencyHistogramSeries;
}

export function formatLatencyMs(latencyMs: number | null): string {
  if (latencyMs === null || !Number.isFinite(latencyMs)) {
    return '—';
  }
  return `${Math.max(0, Math.round(latencyMs))} ms`;
}

/**
 * Returns the last `limit` (default 5) Cloud SQL connection attempts in
 * chronological order (oldest -> most recent) with stable sequence numbers
 * and sanitized diagnostic summaries.
 */
export function getRecentConnectionAttemptLogs(
  samples: readonly HealthCheckSample[],
  limit = 5,
): ConnectionAttemptLogEntry[] {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (samples.length === 0 || safeLimit === 0) return [];

  const indexed = samples.map((sample, originalIndex) => {
    const parsedTime = Date.parse(sample.checkedAt);
    return {
      sample,
      originalIndex,
      sortKey: Number.isNaN(parsedTime) ? originalIndex : parsedTime,
    };
  });

  indexed.sort((a, b) =>
    a.sortKey !== b.sortKey ? a.sortKey - b.sortKey : a.originalIndex - b.originalIndex,
  );

  const totalCount = indexed.length;
  const startIndex = Math.max(0, totalCount - safeLimit);
  const windowSlice = indexed.slice(startIndex);

  return windowSlice.map(({ sample }, idx) => {
    const fallbackMessage =
      sample.databaseStatus === 'connected'
        ? 'Cloud SQL PostgreSQL instance responding normally.'
        : 'Unable to reach the Cloud SQL database instance.';

    return {
      sequenceNumber: startIndex + idx + 1,
      checkedAt: sample.checkedAt,
      status: sample.status,
      databaseStatus: sample.databaseStatus,
      latencyMs: sample.latencyMs,
      message: sample.message?.trim() || fallbackMessage,
      isLatest: idx === windowSlice.length - 1,
    };
  });
}

export const DEFAULT_LATENCY_ALERT_THRESHOLD_MS = 500;
export const MIN_LATENCY_ALERT_THRESHOLD_MS = 10;
export const MAX_LATENCY_ALERT_THRESHOLD_MS = 10_000;
export const LATENCY_THRESHOLD_PRESETS_MS = [100, 250, 500, 1000] as const;

export type LatencyAlertSeverity = 'normal' | 'high-latency' | 'unavailable';

export interface LatencyAlertEvaluation {
  severity: LatencyAlertSeverity;
  isAlertActive: boolean;
  thresholdMs: number;
  latencyMs: number | null;
  excessMs: number;
  badgeLabel: string;
  summaryMessage: string;
}

export function sanitizeLatencyThresholdMs(
  rawValue: number | string | null | undefined,
  fallback = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
): number {
  const safeFallback = Math.min(
    MAX_LATENCY_ALERT_THRESHOLD_MS,
    Math.max(MIN_LATENCY_ALERT_THRESHOLD_MS, Math.round(fallback)),
  );
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return safeFallback;
  }
  const parsed = typeof rawValue === 'number' ? rawValue : Number(String(rawValue).trim());
  if (!Number.isFinite(parsed)) {
    return safeFallback;
  }
  return Math.min(
    MAX_LATENCY_ALERT_THRESHOLD_MS,
    Math.max(MIN_LATENCY_ALERT_THRESHOLD_MS, Math.round(parsed)),
  );
}

/**
 * Evaluates a Cloud SQL probe round-trip latency against the configured
 * alert threshold (default 500ms) and returns structured status badge metadata.
 */
export function evaluateLatencyAlert(
  latencyMs: number | null,
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
  databaseStatus: DatabaseConnectionStatus = 'connected',
): LatencyAlertEvaluation {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);

  if (
    databaseStatus === 'disconnected' ||
    latencyMs === null ||
    !Number.isFinite(latencyMs)
  ) {
    return {
      severity: 'unavailable',
      isAlertActive: true,
      thresholdMs: safeThreshold,
      latencyMs: null,
      excessMs: 0,
      badgeLabel: 'DB Unreachable',
      summaryMessage: 'Cloud SQL response time unavailable while disconnected.',
    };
  }

  const roundedLatency = Math.max(0, Math.round(latencyMs));
  if (roundedLatency > safeThreshold) {
    const excessMs = roundedLatency - safeThreshold;
    return {
      severity: 'high-latency',
      isAlertActive: true,
      thresholdMs: safeThreshold,
      latencyMs: roundedLatency,
      excessMs,
      badgeLabel: `High Latency (>${safeThreshold}ms)`,
      summaryMessage: `Cloud SQL response time (${roundedLatency} ms) exceeded the ${safeThreshold} ms alert threshold by +${excessMs} ms.`,
    };
  }

  return {
    severity: 'normal',
    isAlertActive: false,
    thresholdMs: safeThreshold,
    latencyMs: roundedLatency,
    excessMs: 0,
    badgeLabel: `Within Threshold (≤${safeThreshold}ms)`,
    summaryMessage: `Cloud SQL response time (${roundedLatency} ms) is within the ${safeThreshold} ms alert threshold.`,
  };
}

export function countLatencyThresholdBreaches(
  samples: readonly HealthCheckSample[],
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
): number {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  return samples.filter(
    (sample) =>
      sample.databaseStatus === 'connected' &&
      sample.latencyMs !== null &&
      Number.isFinite(sample.latencyMs) &&
      Math.round(sample.latencyMs) > safeThreshold,
  ).length;
}

export const DEFAULT_METRICS_LIMIT = 30;
export const MIN_METRICS_LIMIT = 5;
export const MAX_METRICS_LIMIT = 60;

export interface LatencyTrendPoint {
  index: number;
  checkedAt: string;
  timeLabel: string;
  latencyMs: number | null;
  rollingAvgMs: number | null;
  databaseStatus: DatabaseConnectionStatus;
  status: ServiceStatus;
  exceedsThreshold: boolean;
}

export interface LatencyMetricsSummary {
  sampleCount: number;
  connectedCount: number;
  disconnectedCount: number;
  currentMs: number | null;
  averageMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p95Ms: number | null;
  thresholdBreaches: number;
  availabilityPercent: number;
}

export interface SystemHealthMetricsResponse {
  service: string;
  engine: string;
  overallStatus: ServiceStatus;
  databaseStatus: DatabaseConnectionStatus;
  checkedAt: string;
  thresholdMs: number;
  alert: LatencyAlertEvaluation;
  pool: {
    total: number;
    idle: number;
    waiting: number;
  };
  summary: LatencyMetricsSummary;
  series: LatencyTrendPoint[];
}

export function calculatePercentile(
  values: readonly number[],
  percentile: number,
): number | null {
  const finiteValues = values
    .filter((v) => Number.isFinite(v))
    .map((v) => Math.max(0, Math.round(v)));
  if (finiteValues.length === 0) return null;

  finiteValues.sort((a, b) => a - b);
  const clampedP = Math.min(100, Math.max(0, percentile));
  const rank = Math.ceil((clampedP / 100) * finiteValues.length) - 1;
  const idx = Math.min(finiteValues.length - 1, Math.max(0, rank));
  return finiteValues[idx] ?? null;
}

/**
 * Escapes a single CSV cell per RFC 4180 and neutralizes leading spreadsheet
 * formula triggers (=, +, -, @, tab, CR) so exported logs are safe in Excel/Sheets.
 */
export function escapeCsvCell(
  value: string | number | boolean | null | undefined,
): string {
  if (value === null || value === undefined) {
    return '';
  }
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Serializes up to the last 5 chronological Cloud SQL connection attempt logs
 * into a downloadable RFC-4180 CSV document.
 */
export function buildConnectionLogsCsv(
  entries: readonly ConnectionAttemptLogEntry[],
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
): string {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  const lastFive = entries.slice(-5);

  const header = [
    'Attempt',
    'Timestamp (ISO)',
    'Service Status',
    'Database Status',
    'Latency (ms)',
    'Threshold (ms)',
    'Exceeds Threshold',
    'Diagnostic Output',
  ];

  const rows = lastFive.map((entry) => {
    const isConnected = entry.databaseStatus === 'connected';
    const hasLatency =
      isConnected &&
      entry.latencyMs !== null &&
      Number.isFinite(entry.latencyMs);
    const roundedLatency = hasLatency
      ? Math.max(0, Math.round(entry.latencyMs as number))
      : null;
    const exceedsThresholdLabel = !isConnected
      ? 'N/A'
      : roundedLatency !== null && roundedLatency > safeThreshold
        ? 'Yes'
        : 'No';

    return [
      `#${String(entry.sequenceNumber).padStart(2, '0')}`,
      entry.checkedAt,
      entry.status,
      entry.databaseStatus,
      roundedLatency !== null ? roundedLatency : '',
      safeThreshold,
      exceedsThresholdLabel,
      entry.message,
    ]
      .map(escapeCsvCell)
      .join(',');
  });

  return [header.map(escapeCsvCell).join(','), ...rows].join('\r\n');
}

export function buildConnectionLogsCsvFilename(now: Date = new Date()): string {
  const isoStamp = now
    .toISOString()
    .slice(0, 19)
    .replace(/:/g, '-');
  return `cloud-sql-connection-logs-${isoStamp}Z.csv`;
}

export const DEFAULT_UPTIME_SLA_TARGET_PERCENT = 99.9;
export const UPTIME_WINDOW_HOURS = 24;

export type UptimeBucketStatus =
  | 'operational'
  | 'degraded'
  | 'incident'
  | 'no-data';

export interface UptimeHourlyBucket {
  hourIndex: number;
  hourStartIso: string;
  hourLabel: string;
  totalChecks: number;
  healthyChecks: number;
  degradedChecks: number;
  uptimePercent: number | null;
  avgLatencyMs: number | null;
  isCurrentHour: boolean;
  status: UptimeBucketStatus;
}

export interface Uptime24hSummary {
  windowHours: 24;
  overallUptimePercent: number;
  slaTargetPercent: number;
  totalChecks: number;
  healthyChecks: number;
  degradedChecks: number;
  hoursWithData: number;
  lowestBucketPercent: number | null;
  meetsSla: boolean;
}

export interface Uptime24hSeries {
  generatedAt: string;
  summary: Uptime24hSummary;
  buckets: UptimeHourlyBucket[];
}

function formatUtcHourLabel(date: Date): string {
  return `${String(date.getUTCHours()).padStart(2, '0')}:00`;
}

/**
 * Aggregates health check samples into 24 chronological 1-hour UTC buckets
 * ending at the current UTC hour, calculating per-hour uptime percentage,
 * weighted 24-hour availability, lowest hourly bucket, and SLA compliance.
 */
export function buildUptime24hSeries(
  samples: readonly HealthCheckSample[],
  now: Date = new Date(),
  slaTargetPercent = DEFAULT_UPTIME_SLA_TARGET_PERCENT,
): Uptime24hSeries {
  const safeSlaTarget = Number.isFinite(slaTargetPercent)
    ? Math.min(100, Math.max(0, Number(slaTargetPercent.toFixed(2))))
    : DEFAULT_UPTIME_SLA_TARGET_PERCENT;

  const currentHourStartMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
    0,
    0,
    0,
  );
  const hourMs = 3_600_000;
  const windowStartMs = currentHourStartMs - (UPTIME_WINDOW_HOURS - 1) * hourMs;
  const windowEndMs = currentHourStartMs + hourMs;

  const accumulators = Array.from({ length: UPTIME_WINDOW_HOURS }, (_, idx) => {
    const startMs = windowStartMs + idx * hourMs;
    const startDate = new Date(startMs);
    return {
      hourIndex: idx,
      startMs,
      hourStartIso: startDate.toISOString(),
      hourLabel: formatUtcHourLabel(startDate),
      totalChecks: 0,
      healthyChecks: 0,
      degradedChecks: 0,
      latencySum: 0,
      latencyCount: 0,
      isCurrentHour: idx === UPTIME_WINDOW_HOURS - 1,
    };
  });

  for (const sample of samples) {
    const parsedMs = Date.parse(sample.checkedAt);
    if (
      Number.isNaN(parsedMs) ||
      parsedMs < windowStartMs ||
      parsedMs >= windowEndMs
    ) {
      continue;
    }
    const bucketIdx = Math.floor((parsedMs - windowStartMs) / hourMs);
    if (bucketIdx < 0 || bucketIdx >= UPTIME_WINDOW_HOURS) {
      continue;
    }

    const bucket = accumulators[bucketIdx];
    if (!bucket) continue;
    bucket.totalChecks += 1;
    const isHealthy =
      sample.status === 'operational' && sample.databaseStatus === 'connected';
    if (isHealthy) {
      bucket.healthyChecks += 1;
    } else {
      bucket.degradedChecks += 1;
    }

    if (
      sample.databaseStatus === 'connected' &&
      sample.latencyMs !== null &&
      Number.isFinite(sample.latencyMs)
    ) {
      bucket.latencySum += Math.max(0, Math.round(sample.latencyMs));
      bucket.latencyCount += 1;
    }
  }

  let totalChecks = 0;
  let healthyChecks = 0;
  let degradedChecks = 0;
  let hoursWithData = 0;
  let lowestBucketPercent: number | null = null;

  const buckets: UptimeHourlyBucket[] = accumulators.map((acc) => {
    if (acc.totalChecks === 0) {
      return {
        hourIndex: acc.hourIndex,
        hourStartIso: acc.hourStartIso,
        hourLabel: acc.hourLabel,
        totalChecks: 0,
        healthyChecks: 0,
        degradedChecks: 0,
        uptimePercent: null,
        avgLatencyMs: null,
        isCurrentHour: acc.isCurrentHour,
        status: 'no-data',
      };
    }

    totalChecks += acc.totalChecks;
    healthyChecks += acc.healthyChecks;
    degradedChecks += acc.degradedChecks;
    hoursWithData += 1;

    const uptimePercent = Number(
      ((acc.healthyChecks / acc.totalChecks) * 100).toFixed(1),
    );
    if (lowestBucketPercent === null || uptimePercent < lowestBucketPercent) {
      lowestBucketPercent = uptimePercent;
    }

    const status: UptimeBucketStatus =
      uptimePercent >= safeSlaTarget
        ? 'operational'
        : uptimePercent >= 95
          ? 'degraded'
          : 'incident';

    return {
      hourIndex: acc.hourIndex,
      hourStartIso: acc.hourStartIso,
      hourLabel: acc.hourLabel,
      totalChecks: acc.totalChecks,
      healthyChecks: acc.healthyChecks,
      degradedChecks: acc.degradedChecks,
      uptimePercent,
      avgLatencyMs:
        acc.latencyCount > 0
          ? Math.round(acc.latencySum / acc.latencyCount)
          : null,
      isCurrentHour: acc.isCurrentHour,
      status,
    };
  });

  const overallUptimePercent =
    totalChecks > 0
      ? Number(((healthyChecks / totalChecks) * 100).toFixed(1))
      : 100;

  return {
    generatedAt: now.toISOString(),
    summary: {
      windowHours: 24,
      overallUptimePercent,
      slaTargetPercent: safeSlaTarget,
      totalChecks,
      healthyChecks,
      degradedChecks,
      hoursWithData,
      lowestBucketPercent,
      meetsSla: overallUptimePercent >= safeSlaTarget,
    },
    buckets,
  };
}

export const HOURLY_LATENCY_WINDOW_MINUTES = 60;

export interface LatencyMinuteBucket {
  minuteIndex: number;
  minuteStartIso: string;
  minuteLabel: string;
  sampleCount: number;
  connectedCount: number;
  avgLatencyMs: number | null;
  minLatencyMs: number | null;
  maxLatencyMs: number | null;
  exceedsThreshold: boolean;
  isCurrentMinute: boolean;
}

export interface HourlyLatencySummary {
  windowMinutes: 60;
  overallAvgMs: number | null;
  minMinuteAvgMs: number | null;
  maxMinuteAvgMs: number | null;
  latestMinuteAvgMs: number | null;
  activeMinutes: number;
  totalSamples: number;
  breachedMinutes: number;
}

export interface HourlyLatencySeries {
  generatedAt: string;
  thresholdMs: number;
  summary: HourlyLatencySummary;
  buckets: LatencyMinuteBucket[];
}

function formatUtcMinuteLabel(date: Date): string {
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Aggregates health check samples into 60 chronological 1-minute UTC buckets
 * ending at the current UTC minute, computing average/min/max latency per minute
 * and overall 1-hour weighted latency summary for Recharts LineChart plotting.
 */
export function buildHourlyAverageLatencySeries(
  samples: readonly HealthCheckSample[],
  now: Date = new Date(),
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
): HourlyLatencySeries {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  const minuteMs = 60_000;
  const currentMinuteStartMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
    now.getUTCMinutes(),
    0,
    0,
  );
  const windowStartMs =
    currentMinuteStartMs - (HOURLY_LATENCY_WINDOW_MINUTES - 1) * minuteMs;
  const windowEndMs = currentMinuteStartMs + minuteMs;

  const accumulators = Array.from(
    { length: HOURLY_LATENCY_WINDOW_MINUTES },
    (_, idx) => {
      const startMs = windowStartMs + idx * minuteMs;
      const startDate = new Date(startMs);
      return {
        minuteIndex: idx,
        minuteStartIso: startDate.toISOString(),
        minuteLabel: formatUtcMinuteLabel(startDate),
        sampleCount: 0,
        connectedCount: 0,
        latencySum: 0,
        minLatencyMs: null as number | null,
        maxLatencyMs: null as number | null,
        isCurrentMinute: idx === HOURLY_LATENCY_WINDOW_MINUTES - 1,
      };
    },
  );

  let weightedLatencySum = 0;
  let weightedConnectedCount = 0;
  let totalSamples = 0;

  for (const sample of samples) {
    const parsedMs = Date.parse(sample.checkedAt);
    if (
      Number.isNaN(parsedMs) ||
      parsedMs < windowStartMs ||
      parsedMs >= windowEndMs
    ) {
      continue;
    }
    const bucketIdx = Math.floor((parsedMs - windowStartMs) / minuteMs);
    if (bucketIdx < 0 || bucketIdx >= HOURLY_LATENCY_WINDOW_MINUTES) {
      continue;
    }

    const bucket = accumulators[bucketIdx];
    if (!bucket) continue;
    bucket.sampleCount += 1;
    totalSamples += 1;

    if (
      sample.databaseStatus === 'connected' &&
      sample.latencyMs !== null &&
      Number.isFinite(sample.latencyMs)
    ) {
      const latency = Math.max(0, Math.round(sample.latencyMs));
      bucket.connectedCount += 1;
      bucket.latencySum += latency;
      bucket.minLatencyMs =
        bucket.minLatencyMs === null
          ? latency
          : Math.min(bucket.minLatencyMs, latency);
      bucket.maxLatencyMs =
        bucket.maxLatencyMs === null
          ? latency
          : Math.max(bucket.maxLatencyMs, latency);

      weightedLatencySum += latency;
      weightedConnectedCount += 1;
    }
  }

  let activeMinutes = 0;
  let breachedMinutes = 0;
  let minMinuteAvgMs: number | null = null;
  let maxMinuteAvgMs: number | null = null;
  let latestMinuteAvgMs: number | null = null;

  const buckets: LatencyMinuteBucket[] = accumulators.map((acc) => {
    const avgLatencyMs =
      acc.connectedCount > 0
        ? Math.round(acc.latencySum / acc.connectedCount)
        : null;
    const exceedsThreshold =
      avgLatencyMs !== null && avgLatencyMs > safeThreshold;

    if (avgLatencyMs !== null) {
      activeMinutes += 1;
      latestMinuteAvgMs = avgLatencyMs;
      minMinuteAvgMs =
        minMinuteAvgMs === null
          ? avgLatencyMs
          : Math.min(minMinuteAvgMs, avgLatencyMs);
      maxMinuteAvgMs =
        maxMinuteAvgMs === null
          ? avgLatencyMs
          : Math.max(maxMinuteAvgMs, avgLatencyMs);
      if (exceedsThreshold) {
        breachedMinutes += 1;
      }
    }

    return {
      minuteIndex: acc.minuteIndex,
      minuteStartIso: acc.minuteStartIso,
      minuteLabel: acc.minuteLabel,
      sampleCount: acc.sampleCount,
      connectedCount: acc.connectedCount,
      avgLatencyMs,
      minLatencyMs: acc.minLatencyMs,
      maxLatencyMs: acc.maxLatencyMs,
      exceedsThreshold,
      isCurrentMinute: acc.isCurrentMinute,
    };
  });

  const overallAvgMs =
    weightedConnectedCount > 0
      ? Math.round(weightedLatencySum / weightedConnectedCount)
      : null;

  return {
    generatedAt: now.toISOString(),
    thresholdMs: safeThreshold,
    summary: {
      windowMinutes: 60,
      overallAvgMs,
      minMinuteAvgMs,
      maxMinuteAvgMs,
      latestMinuteAvgMs,
      activeMinutes,
      totalSamples,
      breachedMinutes,
    },
    buckets,
  };
}

export type LatencyHistogramBand = 'nominal' | 'warning' | 'breach';

export interface LatencyHistogramBucket {
  id: string;
  label: string;
  minMs: number;
  maxMs: number | null;
  count: number;
  percentage: number;
  band: LatencyHistogramBand;
}

export interface LatencyHistogramSummary {
  windowMinutes: 60;
  totalConnectedSamples: number;
  disconnectedSamples: number;
  medianMs: number | null;
  p95Ms: number | null;
  minMs: number | null;
  maxMs: number | null;
  dominantBucketLabel: string | null;
  dominantBucketSharePercent: number;
  withinThresholdPercent: number;
}

export interface LatencyHistogramSeries {
  generatedAt: string;
  thresholdMs: number;
  summary: LatencyHistogramSummary;
  buckets: LatencyHistogramBucket[];
}

export const LATENCY_HISTOGRAM_BUCKETS_SPEC: ReadonlyArray<{
  id: string;
  label: string;
  minMs: number;
  maxMs: number | null;
}> = [
  { id: '0-50', label: '0–50ms', minMs: 0, maxMs: 50 },
  { id: '51-100', label: '51–100ms', minMs: 51, maxMs: 100 },
  { id: '101-200', label: '101–200ms', minMs: 101, maxMs: 200 },
  { id: '201-350', label: '201–350ms', minMs: 201, maxMs: 350 },
  { id: '351-500', label: '351–500ms', minMs: 351, maxMs: 500 },
  { id: '501-1000', label: '501–1000ms', minMs: 501, maxMs: 1000 },
  { id: '1000+', label: '>1000ms', minMs: 1001, maxMs: null },
];

export function classifyHistogramBucketBand(
  minMs: number,
  maxMs: number | null,
  thresholdMs: number,
): LatencyHistogramBand {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  if (minMs > safeThreshold) {
    return 'breach';
  }
  if (maxMs === null || maxMs > safeThreshold) {
    return 'warning';
  }
  return 'nominal';
}

/**
 * Buckets connected response times over the trailing 60-minute window into
 * latency distribution bins for Recharts BarChart histogram visualization.
 */
export function buildHourlyLatencyHistogram(
  samples: readonly HealthCheckSample[],
  now: Date = new Date(),
  thresholdMs = DEFAULT_LATENCY_ALERT_THRESHOLD_MS,
): LatencyHistogramSeries {
  const safeThreshold = sanitizeLatencyThresholdMs(thresholdMs);
  const nowMs = now.getTime();
  const windowStartMs = nowMs - HOURLY_LATENCY_WINDOW_MINUTES * 60_000;

  const counts = LATENCY_HISTOGRAM_BUCKETS_SPEC.map(() => 0);
  const connectedLatencies: number[] = [];
  let disconnectedSamples = 0;

  for (const sample of samples) {
    const parsedMs = Date.parse(sample.checkedAt);
    if (
      Number.isNaN(parsedMs) ||
      parsedMs < windowStartMs ||
      parsedMs > nowMs + 60_000
    ) {
      continue;
    }

    if (
      sample.databaseStatus !== 'connected' ||
      sample.latencyMs === null ||
      !Number.isFinite(sample.latencyMs)
    ) {
      disconnectedSamples += 1;
      continue;
    }

    const latency = Math.max(0, Math.round(sample.latencyMs));
    connectedLatencies.push(latency);

    const bucketIndex = LATENCY_HISTOGRAM_BUCKETS_SPEC.findIndex(
      (spec) =>
        latency >= spec.minMs &&
        (spec.maxMs === null || latency <= spec.maxMs),
    );
    if (bucketIndex !== -1) {
      counts[bucketIndex] = (counts[bucketIndex] ?? 0) + 1;
    }
  }

  const totalConnectedSamples = connectedLatencies.length;
  let dominantBucketLabel: string | null = null;
  let dominantBucketCount = 0;
  let dominantBucketSharePercent = 0;

  const buckets: LatencyHistogramBucket[] = LATENCY_HISTOGRAM_BUCKETS_SPEC.map(
    (spec, idx) => {
      const count = counts[idx] ?? 0;
      const percentage =
        totalConnectedSamples > 0
          ? Number(((count / totalConnectedSamples) * 100).toFixed(1))
          : 0;
      if (count > dominantBucketCount) {
        dominantBucketCount = count;
        dominantBucketLabel = spec.label;
        dominantBucketSharePercent = percentage;
      }
      return {
        id: spec.id,
        label: spec.label,
        minMs: spec.minMs,
        maxMs: spec.maxMs,
        count,
        percentage,
        band: classifyHistogramBucketBand(spec.minMs, spec.maxMs, safeThreshold),
      };
    },
  );

  const withinCount = connectedLatencies.filter(
    (ms) => ms <= safeThreshold,
  ).length;
  const withinThresholdPercent =
    totalConnectedSamples > 0
      ? Number(((withinCount / totalConnectedSamples) * 100).toFixed(1))
      : 100;

  return {
    generatedAt: now.toISOString(),
    thresholdMs: safeThreshold,
    summary: {
      windowMinutes: 60,
      totalConnectedSamples,
      disconnectedSamples,
      medianMs: calculatePercentile(connectedLatencies, 50),
      p95Ms: calculatePercentile(connectedLatencies, 95),
      minMs:
        totalConnectedSamples > 0 ? Math.min(...connectedLatencies) : null,
      maxMs:
        totalConnectedSamples > 0 ? Math.max(...connectedLatencies) : null,
      dominantBucketLabel,
      dominantBucketSharePercent,
      withinThresholdPercent,
    },
    buckets,
  };
}
