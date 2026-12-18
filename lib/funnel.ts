/**
 * Landing-page funnel, counted in PEOPLE rather than page loads.
 *
 * `webinar_visits` has one row per page load. Registrants come back to the
 * page (to grab the join link, add to calendar, sign up for another webinar),
 * so loads ÷ registrations badly understates conversion — a 90% page read as
 * 35%. This module splits the loads into:
 *
 *  - known visitors:  distinct emails whose visit was NOT after they had
 *                     already registered (personalized link / remembered)
 *  - return visits:   loads by someone who had already registered — excluded
 *                     from every denominator
 *  - anonymous visits: loads with no email (website / social links). These
 *                     can't be de-duplicated, so they stay a count of loads.
 *  - late visits:     loads after the webinar started (replay hunters, people
 *                     opening an old email) — too late to register, excluded.
 */

export interface VisitRow {
  source: string | null;
  email: string | null;
  ts: string;
}

export interface FunnelRegEvent {
  email: string;
  source: string | null;
  status: string | null;
  ts: string;
}

export interface ChannelFunnel {
  name: string;
  /** Raw page loads for this source. */
  visits: number;
  /** Distinct known visitors + anonymous loads (return visits excluded). */
  visitors: number;
  registrations: number;
  /** registrations ÷ visitors, capped at 100. null when no visitors. */
  rate: number | null;
}

export interface Funnel {
  /** Raw page loads. */
  pageLoads: number;
  knownVisitors: number;
  knownRegistered: number;
  /** Known visitors who never registered — the reminder audience. */
  knownNotRegistered: string[];
  anonymousVisits: number;
  returnVisits: number;
  /** Distinct registrants who came back after registering. */
  returningRegistrants: number;
  /** Loads after the webinar started — excluded from everything above. */
  lateVisits: number;
  /** knownRegistered ÷ knownVisitors. null when there are no known visitors. */
  conversion: number | null;
  channels: ChannelFunnel[];
}

/** A visit this soon after the registration is the same page load, not a return. */
const SAME_LOAD_MS = 10_000;

const norm = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();
const srcKey = (s: string | null | undefined) => (s ?? "direct").toLowerCase();

/**
 * @param registeredEmails every email known to be registered by ANY route
 *   (Zoom's registrant list, attendance rows) — so a visitor who registered on
 *   Zoom's own page isn't counted as "clicked but didn't register".
 */
export function computeFunnel(
  visits: VisitRow[],
  regEvents: FunnelRegEvent[],
  registeredEmails: Iterable<string> = [],
  /** Webinar start (ISO). Visits after it are "late" and left out. */
  startTime?: string | null
): Funnel {
  const cutoff = startTime ? new Date(startTime).getTime() : Number.POSITIVE_INFINITY;
  // First time each person registered through the app ("duplicate" = Zoom
  // said they were already registered, so they are registered too).
  const firstReg = new Map<string, number>();
  const regsBySource = new Map<string, Set<string>>();
  for (const r of regEvents) {
    if (r.source === "backfill") continue;
    if (r.status !== "success" && r.status !== "duplicate") continue;
    const email = norm(r.email);
    if (!email) continue;
    const t = new Date(r.ts).getTime();
    const prev = firstReg.get(email);
    if (prev === undefined || t < prev) firstReg.set(email, t);
    if (r.status === "success") {
      const k = srcKey(r.source);
      if (!regsBySource.has(k)) regsBySource.set(k, new Set());
      regsBySource.get(k)!.add(email);
    }
  }

  const registered = new Set<string>(firstReg.keys());
  for (const e of registeredEmails) {
    const email = norm(e);
    if (email) registered.add(email);
  }

  const known = new Set<string>();
  const returning = new Set<string>();
  let anonymousVisits = 0;
  let returnVisits = 0;
  let lateVisits = 0;
  const perSource = new Map<string, { visits: number; known: Set<string>; anon: number }>();
  const bucket = (k: string) => {
    let b = perSource.get(k);
    if (!b) {
      b = { visits: 0, known: new Set(), anon: 0 };
      perSource.set(k, b);
    }
    return b;
  };

  for (const v of visits) {
    const b = bucket(srcKey(v.source));
    b.visits++;
    const at = new Date(v.ts).getTime();
    if (at > cutoff) {
      lateVisits++;
      continue;
    }
    const email = norm(v.email);
    if (!email) {
      anonymousVisits++;
      b.anon++;
      continue;
    }
    const regAt = firstReg.get(email);
    if (regAt !== undefined && at > regAt + SAME_LOAD_MS) {
      returnVisits++;
      returning.add(email);
      continue;
    }
    known.add(email);
    b.known.add(email);
  }

  const knownNotRegistered = [...known].filter((e) => !registered.has(e)).sort();
  const knownRegistered = known.size - knownNotRegistered.length;

  const keys = new Set([...perSource.keys(), ...regsBySource.keys()]);
  const channels: ChannelFunnel[] = [...keys].map((name) => {
    const b = perSource.get(name);
    const visitors = (b?.known.size ?? 0) + (b?.anon ?? 0);
    const registrations = regsBySource.get(name)?.size ?? 0;
    return {
      name,
      visits: b?.visits ?? 0,
      visitors,
      registrations,
      rate: visitors > 0 ? Math.min(100, Math.round((registrations / visitors) * 100)) : null,
    };
  });

  return {
    pageLoads: visits.length,
    knownVisitors: known.size,
    knownRegistered,
    knownNotRegistered,
    anonymousVisits,
    returnVisits,
    returningRegistrants: returning.size,
    lateVisits,
    conversion: known.size > 0 ? Math.round((knownRegistered / known.size) * 100) : null,
    channels,
  };
}
