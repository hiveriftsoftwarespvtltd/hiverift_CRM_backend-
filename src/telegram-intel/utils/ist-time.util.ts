const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function toIstDate(date: Date = new Date()): Date {
  return new Date(date.getTime() + IST_OFFSET_MS);
}

export function formatIst(date: Date | string | number = new Date()): string {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return 'N/A';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(d) + ' IST';
  } catch {
    const ist = toIstDate(d);
    return ist.toISOString().replace('T', ' ').slice(0, 19) + ' IST';
  }
}

export function getIstDayBounds(offsetDays = 0, now: Date = new Date()): { start: Date; end: Date; label: string } {
  const istNow = toIstDate(now);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const day = istNow.getUTCDate() + offsetDays;
  const startUtcMs = Date.UTC(y, m, day, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endUtcMs = Date.UTC(y, m, day, 23, 59, 59, 999) - IST_OFFSET_MS;
  const labelDate = new Date(Date.UTC(y, m, day));
  const label = labelDate.toISOString().slice(0, 10);
  return {
    start: new Date(startUtcMs),
    end: new Date(endUtcMs),
    label,
  };
}

export function getIstLastHourBounds(now: Date = new Date()): { start: Date; end: Date } {
  const end = new Date(now.getTime());
  const start = new Date(now.getTime() - 60 * 60 * 1000);
  return { start, end };
}

export function getIstClockParts(now: Date = new Date()): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dateKey: string;
  hourKey: string;
} {
  const ist = toIstDate(now);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  const hour = ist.getUTCHours();
  const minute = ist.getUTCMinutes();
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateKey = `${year}-${pad(month)}-${pad(day)}`;
  const hourKey = `${dateKey}-${pad(hour)}`;
  return { year, month, day, hour, minute, dateKey, hourKey };
}
