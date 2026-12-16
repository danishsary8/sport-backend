import { expect, it } from 'vitest';
import {
  buildHourlyAverageLatencySeries,
  buildHourlyLatencyHistogram,
  buildUptime24hSeries,
  calculatePercentile,
  type HealthCheckSample,
} from '../../src/contracts/health.js';
import { summarizeLatencyMetrics } from '../../src/modules/health/system/metrics.js';

it('agrees on latency percentiles and availability across a UTC day boundary', () => {
  const now = new Date('2026-01-01T00:01:00Z');
  const samples: HealthCheckSample[] = [100, 650, null].map((latencyMs, i) => ({
    checkedAt: new Date(now.getTime() - (2 - i) * 60000).toISOString(),
    latencyMs,
    status: latencyMs === null ? 'degraded' : 'operational',
    databaseStatus: latencyMs === null ? 'disconnected' : 'connected',
  }));
  const summary = summarizeLatencyMetrics(samples, 500);
  expect(summary).toMatchObject({ p95Ms: 650, availabilityPercent: 66.7, thresholdBreaches: 1 });
  expect(buildUptime24hSeries(samples, now).summary).toMatchObject({
    totalChecks: 3, healthyChecks: 2, overallUptimePercent: summary.availabilityPercent,
  });
  expect(buildHourlyAverageLatencySeries(samples, now).summary).toMatchObject({ totalSamples: 3, breachedMinutes: 1 });
  expect(buildHourlyLatencyHistogram(samples, now).summary).toMatchObject({
    totalConnectedSamples: 2, p95Ms: summary.p95Ms, medianMs: 100,
  });
});

it('keeps missing measurements distinct from zero latency', () => {
  expect(calculatePercentile([NaN, Infinity], 95)).toBeNull();
  expect(calculatePercentile([0], 95)).toBe(0);
  expect(calculatePercentile([50], NaN)).toBeNull();
});
