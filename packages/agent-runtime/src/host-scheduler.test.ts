import { describe, expect, it } from "vitest";
import { nextScheduleTime } from "./subsystems/schedule-time.js";

const iso = (value: number | undefined) => value === undefined ? value : new Date(value).toISOString();

describe("host schedule wall time", () => {
  it("resolves single-shot schedules and keeps recurring intervals anchored across downtime", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(iso(nextScheduleTime({ kind: "after", afterSeconds: 5 }, now))).toBe("2026-01-01T00:00:05.000Z");
    expect(nextScheduleTime({ kind: "after", afterSeconds: 5 }, now + 6000, now + 5000)).toBeUndefined();
    expect(iso(nextScheduleTime({ kind: "at", at: "2026-01-01T09:00:00+08:00" }, now))).toBe("2026-01-01T01:00:00.000Z");
    expect(() => nextScheduleTime({ kind: "at", at: "2025-12-31T00:00:00Z" }, now)).toThrow("future");
    expect(() => nextScheduleTime({ kind: "at", at: "2026-02-30T00:00:00Z" }, now)).toThrow("calendar");
    expect(iso(nextScheduleTime({ kind: "every", everySeconds: 60 }, now + 181_000, now + 60_000))).toBe("2026-01-01T00:04:00.000Z");
  });

  it("validates IANA zones and rejects ambiguous or missing local absolute instants", () => {
    const timeZone = "America/New_York";
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(() => nextScheduleTime({ kind: "at", at: "2026-03-08T02:30", timeZone }, now)).toThrow("gap");
    expect(() => nextScheduleTime({ kind: "at", at: "2026-11-01T01:30", timeZone }, now)).toThrow("Ambiguous");
    expect(iso(nextScheduleTime({ kind: "at", at: "2026-11-01T01:30:00-05:00", timeZone }, now))).toBe("2026-11-01T06:30:00.000Z");
    expect(() => nextScheduleTime({ kind: "daily", time: "09:00", timeZone: "Unknown/Zone" }, now)).toThrow();
  });

  it("skips missing days and emits recurring overlaps at the earlier UTC instant only", () => {
    const timeZone = "America/New_York";
    expect(iso(nextScheduleTime({ kind: "daily", time: "02:30", timeZone }, Date.parse("2026-03-08T06:59:00Z"))))
      .toBe("2026-03-09T06:30:00.000Z");
    const everyDay = { kind: "cron", expression: "30 1 * * *", timeZone } as const;
    expect(iso(nextScheduleTime(everyDay, Date.parse("2026-11-01T05:02:00Z")))).toBe("2026-11-01T05:30:00.000Z");
    expect(iso(nextScheduleTime(everyDay, Date.parse("2026-11-01T05:40:00Z")))).toBe("2026-11-02T06:30:00.000Z");
    expect(iso(nextScheduleTime({ kind: "cron", expression: "0 9 * JAN MON", timeZone: "Etc/UTC" }, Date.parse("2026-01-01T00:00:00Z"))))
      .toBe("2026-01-05T09:00:00.000Z");
    expect(iso(nextScheduleTime({ kind: "cron", expression: "0 9 */2 JAN MON", timeZone: "Etc/UTC" }, Date.parse("2026-01-01T00:00:00Z"))))
      .toBe("2026-01-05T09:00:00.000Z");
  });
});
