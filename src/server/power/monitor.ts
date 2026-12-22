import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "pg";
import { positiveInteger } from "../config.ts";
import { databaseClient, inTransaction } from "../db.ts";
import { createLogger, errorFields, errorMessage } from "../logger.ts";
import { findCurrentSchedules } from "../outages/repository.ts";
import { getCurrentOutages } from "../outages/service.ts";
import { findChargeAt } from "../stations/repository.ts";
import { powerMessage, powerScheduleDetails } from "../telegram/power.ts";
import { enqueueTelegramMessages } from "../telegram/outbox.ts";

export type PowerStatus = "online" | "offline" | "unknown";
export type State = { status: PowerStatus; lastKnownStatus: "online" | "offline" | null; checkedAt: Date };
type MissedPings = { count: number; firstAt: Date };
const log = createLogger("worker.power");

export function nextPollAt(previous: number, now: number, interval: number): number {
  return Math.max(previous + interval, now);
}

export function observePing(status: PowerStatus | undefined, missedPings: MissedPings | null, result: boolean | null, at: Date) {
  if (result === null) return { status: "unknown", eventAt: at, missedPings: null } as const;
  if (result) return { status: "online", eventAt: at, missedPings: null } as const;
  if (status === "offline") return { status, eventAt: at, missedPings: null };

  const firstAt = missedPings?.firstAt ?? at;
  const count = (missedPings?.count ?? 0) + 1;
  if (count === 3) return { status: "offline", eventAt: firstAt, missedPings: null } as const;
  return { status, eventAt: at, missedPings: { count, firstAt } };
}

export function ping(ip: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const macOS = process.platform === "darwin";
    const args = ["-n", "-c", "1", macOS ? "-t" : "-W", "1", ip];
    const noReplyCode = macOS ? 2 : 1;
    execFile("ping", args, { signal, timeout: 3_000 }, (error, stdout, stderr) => {
      if (!error) return resolve(true);
      if (signal.aborted) return reject(signal.reason);
      const detail = `${stdout} ${stderr}`;
      if (error.code === noReplyCode && !/operation not permitted|permission denied|cannot create|invalid argument/i.test(detail)) return resolve(false);
      reject(new Error(`ping failed: ${stderr.trim() || error.message}`));
    });
  });
}

async function readState(db: Client): Promise<State | undefined> {
  const { rows } = await db.query<State>(`SELECT status, last_known_status AS "lastKnownStatus", checked_at AS "checkedAt" FROM power_monitor_state WHERE id`);
  return rows[0];
}

export async function savePowerState(db: Client, previous: State | undefined, status: PowerStatus, at: Date, notify: boolean, eventAt = at, staleAfterMs = 30_000, successful = false, outageQueue?: string, station?: { id: string; staleAfterMs: number }) {
  const changed = !previous || previous.status !== status;
  const known = status === "unknown" ? previous?.lastKnownStatus ?? null : status;
  await inTransaction(db, async () => {
    let previousStart: Date | null = null;
    const shouldNotify = notify && status !== "unknown" && previous?.lastKnownStatus && previous.lastKnownStatus !== status;
    if (shouldNotify && previous.status === previous.lastKnownStatus) {
      const { rows: [last] } = await db.query<{ status: PowerStatus; observedAt: Date }>(
        `SELECT status, observed_at AS "observedAt" FROM power_monitor_events ORDER BY observed_at DESC, id DESC LIMIT 1`,
      );
      if (last?.status === previous.status) previousStart = last.observedAt;
    }
    if (changed) await db.query("INSERT INTO power_monitor_events (status, observed_at) VALUES ($1, $2)", [status, eventAt]);
    await db.query(`INSERT INTO power_monitor_state (id, status, last_known_status, checked_at, stale_after_ms, last_online_at, last_offline_at)
      VALUES (true, $1::text, $2::text, $3::timestamptz, $4::integer,
        CASE WHEN $5::boolean THEN $3::timestamptz END,
        CASE WHEN $1::text = 'offline' THEN $6::timestamptz END)
      ON CONFLICT (id) DO UPDATE SET status = $1::text, last_known_status = $2::text,
      checked_at = $3::timestamptz, stale_after_ms = $4::integer,
      last_online_at = CASE WHEN $5::boolean THEN $3::timestamptz ELSE power_monitor_state.last_online_at END,
      last_offline_at = CASE WHEN $1::text = 'offline' AND power_monitor_state.last_known_status IS DISTINCT FROM 'offline' THEN $6::timestamptz ELSE power_monitor_state.last_offline_at END`, [status, known, at, staleAfterMs, successful, eventAt]);
    if (shouldNotify) {
      const current = outageQueue ? await getCurrentOutages(outageQueue, eventAt, (date, queue) => findCurrentSchedules(db, date, queue)) : null;
      const schedule = powerScheduleDetails(outageQueue, eventAt, current?.schedules ?? [], current?.stale ?? null);
      const charge = station ? await findChargeAt(db, station.id, eventAt, station.staleAfterMs) : null;
      await enqueueTelegramMessages(db, [powerMessage(status, eventAt, previousStart, schedule, charge)]);
    }
    await db.query("SELECT pg_notify('power_dashboard_updates', $1)", [JSON.stringify({ type: "power" })]);
  });
  return { status, lastKnownStatus: known, checkedAt: at } satisfies State;
}

export async function collectPower(shutdown: AbortSignal, notify: boolean, outageQueue?: string) {
  const ip = process.env.POWER_MONITOR_IP?.trim();
  if (!ip) return;
  if (isIP(ip) !== 4) throw new Error("POWER_MONITOR_IP must be an IPv4 address");
  const interval = positiveInteger("POWER_POLL_INTERVAL_MS", 1_000);
  const stationId = process.env.STATION_ID?.trim();
  const station = stationId ? { id: stationId, staleAfterMs: positiveInteger("STALE_AFTER_MS", 5_000) } : undefined;
  const staleAfterMs = Math.min(2_147_483_647, interval * 2 + 6_000);
  while (!shutdown.aborted) {
    const db = databaseClient("power-monitor");
    const disconnected = new AbortController();
    db.on("error", (error) => disconnected.abort(error));
    db.on("end", () => disconnected.abort());
    const signal = AbortSignal.any([shutdown, disconnected.signal]);
    try {
      await db.connect();
      const { rows: [lock] } = await db.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(hashtextextended('power:monitor', 0)) AS acquired");
      if (lock.acquired) {
        let state = await readState(db);
        if (state && state.status !== "unknown") {
          const unknownAt = new Date(Math.min(Date.now(), state.checkedAt.getTime() + staleAfterMs));
          state = await savePowerState(db, state, "unknown", new Date(), false, unknownAt, staleAfterMs);
        }
        let nextPoll = performance.now();
        let missedPings: MissedPings | null = null;
        while (!signal.aborted) {
          let result: boolean | null;
          try { result = await ping(ip, signal); }
          catch (error) {
            signal.throwIfAborted();
            log.warn("Ping unavailable", { ...errorFields(error), reason: errorMessage(error) });
            result = null;
          }
          const at = new Date();
          const observation = observePing(state?.status, missedPings, result, at);
          missedPings = observation.missedPings;
          const { status, eventAt } = observation;
          if (status !== undefined) {
            if (state?.status !== status && status === "online") log.info("Socket is responding", { ip });
            if (state?.status !== status && status === "offline") log.warn("Socket is not responding", { ip });
            state = await savePowerState(db, state, status, at, notify, eventAt, staleAfterMs, result === true, outageQueue, station);
          }
          const now = performance.now();
          nextPoll = nextPollAt(nextPoll, now, interval);
          await delay(Math.max(0, nextPoll - now), undefined, { signal });
        }
      }
    } catch (error) {
      if (!shutdown.aborted) log.warn("Power monitor interrupted", { ...errorFields(error), reason: errorMessage(error) });
    } finally {
      await db.end().catch(() => undefined);
    }
    await delay(2_000, undefined, { signal: shutdown }).catch(() => undefined);
  }
}
