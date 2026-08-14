import { redis } from '@devvit/web/server';
import { TELEMETRY_EVENTS, type TelemetryEvent } from '../../shared/api';
import { todayDateStr } from './dailyPost';

const ALLTIME_KEY = 'telemetry:alltime';
const dailyKey = (date: string) => `telemetry:daily:${date}`;

// Daily buckets are one per calendar day forever otherwise — expire them well
// past any plausible "compare to a year ago" use case rather than never.
const DAILY_TTL_SECONDS = 60 * 60 * 24 * 400;

const EVENT_SET = new Set<string>(TELEMETRY_EVENTS);
export function isTelemetryEvent(event: string): event is TelemetryEvent {
  return EVENT_SET.has(event);
}

export async function recordTelemetryEvent(event: TelemetryEvent): Promise<void> {
  const key = dailyKey(todayDateStr());
  await Promise.all([
    redis.hIncrBy(ALLTIME_KEY, event, 1),
    redis.hIncrBy(key, event, 1),
  ]);
  await redis.expire(key, DAILY_TTL_SECONDS);
}

export async function fetchTelemetrySummary(): Promise<{
  alltime: Partial<Record<TelemetryEvent, number>>;
  today: Partial<Record<TelemetryEvent, number>>;
  date: string;
}> {
  const date = todayDateStr();
  const [alltimeRaw, todayRaw] = await Promise.all([
    redis.hGetAll(ALLTIME_KEY) as Promise<Record<string, string>>,
    redis.hGetAll(dailyKey(date)) as Promise<Record<string, string>>,
  ]);
  const toCounts = (raw: Record<string, string>): Partial<Record<TelemetryEvent, number>> => {
    const out: Partial<Record<TelemetryEvent, number>> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (isTelemetryEvent(k)) out[k] = Number(v) || 0;
    }
    return out;
  };
  return { alltime: toCounts(alltimeRaw), today: toCounts(todayRaw), date };
}
