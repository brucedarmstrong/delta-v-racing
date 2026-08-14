import type { TelemetryEvent, TelemetryEventRequest, TelemetrySummaryResponse } from '../../shared/api';

// Fire-and-forget: telemetry must never be able to break or stall the
// feature it's instrumenting, so failures (offline, mid-navigation, etc.)
// are swallowed silently instead of surfaced or retried.
export function logEvent(event: TelemetryEvent): void {
  const body: TelemetryEventRequest = { event };
  fetch('/api/telemetry', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  }).catch(() => { /* best-effort */ });
}

export async function fetchTelemetrySummary(): Promise<TelemetrySummaryResponse> {
  const res = await fetch('/api/telemetry/summary');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<TelemetrySummaryResponse>;
}
