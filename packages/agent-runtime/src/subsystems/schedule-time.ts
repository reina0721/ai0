import type { AgentScheduleRule } from "@kernelbrand/protocol";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
type Wall = readonly [year: number, month: number, day: number, hour: number, minute: number, second: number];

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  if (!/^[A-Za-z][A-Za-z0-9_+./-]*$/u.test(timeZone)) throw new TypeError("Expected an IANA time zone");
  return new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: undefined, calendar: "iso8601", numberingSystem: "latn",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

function wallAt(format: Intl.DateTimeFormat, time: number): Wall {
  const parts = format.formatToParts(time);
  const value = (part: Intl.DateTimeFormatPartTypes) => Number(parts.find(entry => entry.type === part)!.value);
  return [value("year"), value("month"), value("day"), value("hour"), value("minute"), value("second")];
}

function wallTime([year, month, day, hour, minute, second]: Wall): number {
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function wallFromIso(value: string): { wall: Wall; ms: number; offset?: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/u.exec(value);
  if (!match) throw new TypeError("Expected a valid ISO 8601 scheduled time");
  const wall = match.slice(1, 7).map(part => Number(part ?? 0)) as unknown as Wall;
  const [year, month, day, hour, minute, second] = wall;
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour > 23 || minute > 59 || second > 59) throw new TypeError("Invalid scheduled calendar date");
  return { wall, ms: Number((match[7] ?? "").padEnd(3, "0")), offset: match[8] };
}

function offsetsNear(format: Intl.DateTimeFormat, day: number): number[] {
  return [...new Set([-2 * DAY, -DAY, 0, DAY, 2 * DAY].map(delta => {
    const time = day + delta;
    return wallTime(wallAt(format, time)) - time;
  }))];
}

function matchingInstants(format: Intl.DateTimeFormat, wall: Wall, offsets: readonly number[]): number[] {
  const nominal = wallTime(wall);
  return offsets.map(offset => nominal - offset).filter(time => wallTime(wallAt(format, time)) === nominal).sort((a, b) => a - b);
}

function absoluteTime(value: string, timeZone?: string): number {
  const { wall, ms, offset } = wallFromIso(value);
  if (offset) {
    const result = Date.parse(value);
    if (!Number.isFinite(result)) throw new TypeError("Invalid scheduled UTC offset");
    if (timeZone) {
      const zoned = wallAt(zoneFormatter(timeZone), result);
      if (wallTime(zoned) !== wallTime(wall)) throw new TypeError("The offset does not match the time zone at the scheduled time");
    }
    return result;
  }
  if (!timeZone) throw new TypeError("A scheduled local time requires an explicit IANA time zone");
  const format = zoneFormatter(timeZone);
  const matches = matchingInstants(format, wall, offsetsNear(format, wallTime(wall)));
  if (matches.length !== 1) throw new TypeError(matches.length ? "Ambiguous scheduled time: supply an explicit UTC offset" : "Scheduled time falls in a clock gap");
  return matches[0]! + ms;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function cronValues(field: string, minimum: number, maximum: number, names?: string[]): number[] {
  const resolve = (value: string) => /^\d+$/u.test(value) ? Number(value) : (names?.indexOf(value) ?? -100) + minimum;
  const result = new Set<number>();
  for (const token of field.split(",")) {
    const sections = token.split("/");
    const [range, interval] = sections;
    if (!range || sections.length > 2 || (interval !== undefined && !/^\d+$/u.test(interval))) throw new TypeError("Invalid cron field");
    const step = Number(interval ?? "1");
    const bounds = range.split("-");
    if (bounds.length > 2) throw new TypeError("Invalid cron range");
    const start = range === "*" ? minimum : resolve(bounds[0]!);
    const end = range === "*" || (bounds.length === 1 && interval !== undefined) ? maximum : resolve(bounds.at(-1)!);
    if (!Number.isSafeInteger(step) || step < 1 || start < minimum || end > maximum || start > end) throw new TypeError("Invalid cron range or interval");
    for (let value = start; value <= end; value += step) result.add(value);
  }
  return [...result].sort((left, right) => left - right);
}

function wallRule(rule: Extract<AgentScheduleRule, { kind: "daily" | "cron" }>) {
  if (rule.kind === "daily") {
    const [hour, minute, second = 0] = rule.time.split(":").map(Number) as [number, number, number?];
    if (hour > 23 || minute > 59 || second > 59) throw new TypeError("Invalid daily scheduled time");
    return { hours: [hour], minutes: [minute], second, includesDay: (_day: Date) => true };
  }
  const fields = rule.expression.toLowerCase().split(/\s+/u);
  if (fields.length !== 5) throw new TypeError("Cron must have exactly five fields");
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const days = cronValues(day, 1, 31);
  const months = cronValues(month, 1, 12, MONTH_NAMES);
  const weekdays = cronValues(weekday, 0, 7, WEEKDAY_NAMES).map(value => value % 7);
  return { hours: cronValues(hour, 0, 23), minutes: cronValues(minute, 0, 59), second: 0, includesDay(date: Date) {
    if (!months.includes(date.getUTCMonth() + 1)) return false;
    const dayMatch = days.includes(date.getUTCDate());
    const weekdayMatch = weekdays.includes(date.getUTCDay());
    return day.startsWith("*") || weekday.startsWith("*") ? dayMatch && weekdayMatch : dayMatch || weekdayMatch;
  } };
}

export function nextScheduleTime(rule: AgentScheduleRule, afterMs: number, previousMs?: number): number | undefined {
  if (rule.kind === "after") return previousMs === undefined ? afterMs + rule.afterSeconds * 1000 : undefined;
  if (rule.kind === "at") {
    if (previousMs !== undefined) return undefined;
    const result = absoluteTime(rule.at, rule.timeZone);
    if (result <= afterMs) throw new RangeError("The scheduled instant must be in the future");
    return result;
  }
  if (rule.kind === "every") {
    const interval = rule.everySeconds * 1000;
    const anchor = previousMs ?? afterMs;
    return anchor + Math.max(1, Math.floor((afterMs - anchor) / interval) + 1) * interval;
  }
  const format = zoneFormatter(rule.timeZone);
  const [year, month, day] = wallAt(format, afterMs);
  const matcher = wallRule(rule);
  const initialDay = Date.UTC(year, month - 1, day);
  for (let index = 0; index <= 366 * 8; index++) {
    const nominal = initialDay + index * DAY;
    const date = new Date(nominal);
    if (!matcher.includesDay(date)) continue;
    const offsets = offsetsNear(format, nominal);
    for (const hour of matcher.hours) for (const minute of matcher.minutes) {
      const [first] = matchingInstants(format, [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, matcher.second], offsets);
      if (first !== undefined && first > afterMs) return first;
    }
  }
  throw new RangeError("The schedule has no matching date within eight years");
}
