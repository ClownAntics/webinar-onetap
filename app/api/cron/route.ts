import { NextResponse } from "next/server";
import { syncBlogPosts, type BlogSyncResult } from "@/lib/blog-posts";
import { listWebinars, fetchRegistrants, type ZoomWebinar } from "@/lib/zoom";
import { appSupabase } from "@/lib/supabase";
import { syncAttendance } from "@/lib/attendance";
import { computeAllWebinarMetrics, writeSummaryCache } from "@/lib/reporting";
import { pushRegistration, pushAttended, pushStarting, hasOmnisend, type WebinarEventInfo } from "@/lib/omnisend";
import type { Brand } from "@/lib/brands";
import { cronAuthorized } from "@/lib/cron-auth";

export const runtime = "nodejs";
export const maxDuration = 300;

// Sweep registrations into Omnisend for webinars starting within this window.
const SWEEP_DAYS = 14;
// "webinar starting" fires when 0 < start - now <= this (needs a ~15min cron;
// webinar_send_log makes overlap harmless).
const STARTING_WINDOW_MS = 20 * 60_000;
/**
 * T-15 "webinar starting" SMS — DISABLED 2026-08-20, purely a hosting limit.
 *
 * Vercel's Hobby plan caps cron at ONCE PER DAY and fails the deployment on a
 * more frequent expression, so vercel.json runs daily. A daily tick can only
 * land inside a webinar's 20-minute pre-start window by coincidence, which
 * would text a lucky few registrants and silently skip everyone else —
 * inconsistent sends are worse than none, so the block is gated off entirely.
 *
 * TO RESTORE: upgrade to Vercel Pro (or point an external scheduler at
 * /api/cron behind CRON_SECRET), set the vercel.json schedule back to every
 * 15 minutes, and flip this to true. Nothing else needs to change.
 */
const STARTING_ENABLED = false;

interface CronReport {
  scheduleRefreshed: string[];
  attendanceSynced: string[];
  omnisendRegistered: number;
  omnisendAttended: number;
  webinarStarting: number;
  errors: string[];
}

/**
 * Vercel Cron (every 15 min, schedule in vercel.json). Everything idempotent —
 * Omnisend pushes and events are recorded in webinar_send_log before/after
 * firing, so reruns never double-send. Per SPEC-omnisend-sms.md.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const now = Date.now();
  const r: CronReport = { scheduleRefreshed: [], attendanceSynced: [], omnisendRegistered: 0, omnisendAttended: 0, webinarStarting: 0, errors: [] };
  const sb = appSupabase();

  let upcoming: ZoomWebinar[] = [];
  let past: ZoomWebinar[] = [];
  try {
    [upcoming, past] = await Promise.all([listWebinars("upcoming"), listWebinars("past")]);
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }

  // Config lookup (brand + display titles) for event payloads.
  const { data: cfgData } = await sb
    .from("webinar_config")
    .select("webinar_id, brand, display_title, zoom_topic, start_time");
  const cfg = new Map((cfgData ?? []).map((c) => [c.webinar_id, c]));

  // ---- 0) Schedule refresh: Zoom is the source of truth for start times. ----
  // A webinar rescheduled in Zoom otherwise keeps its stale date here forever
  // (bit us 2026-08-26: masterclass moved Sep 10 -> Sep 24, app kept Sep 10).
  for (const w of upcoming) {
    const c = cfg.get(w.id);
    if (!c || !w.start_time) continue;
    const zoomMs = new Date(w.start_time).getTime();
    const storedMs = c.start_time ? new Date(c.start_time).getTime() : NaN;
    if (zoomMs === storedMs) continue;
    try {
      const end = new Date(zoomMs + (w.duration ?? 60) * 60_000).toISOString();
      await sb
        .from("webinar_config")
        .update({ start_time: w.start_time, end_time: end })
        .eq("webinar_id", w.id);
      c.start_time = w.start_time; // keep this run's event payloads correct too
      r.scheduleRefreshed.push(w.id);
    } catch (err) {
      r.errors.push(`schedule-refresh ${w.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const infoFor = (w: ZoomWebinar): WebinarEventInfo => {
    const c = cfg.get(w.id);
    return {
      webinarId: w.id,
      topic: c?.display_title ?? c?.zoom_topic ?? w.topic ?? w.id,
      startTime: c?.start_time ?? w.start_time ?? null,
      brand: ((c?.brand as Brand) ?? "facepaint") as Brand,
    };
  };

  // Send-log lookup for the webinars we might touch this run.
  const touchIds = [...new Set([...upcoming.map((w) => w.id), ...past.map((w) => w.id)])];
  const { data: logData } = await sb
    .from("webinar_send_log")
    .select("webinar_id, send_type, email")
    .in("webinar_id", touchIds);
  const logged = new Set((logData ?? []).map((l) => `${l.webinar_id}|${l.send_type}|${l.email}`));
  const logRows: { webinar_id: string; send_type: string; email: string }[] = [];
  const mark = (wid: string, type: string, email: string) => {
    logged.add(`${wid}|${type}|${email}`);
    logRows.push({ webinar_id: wid, send_type: type, email });
  };

  // ---- 1) Attendance sync shortly after each webinar ends -------------------
  for (const w of past) {
    const ended = new Date(w.start_time).getTime() + (w.duration ?? 60) * 60_000;
    if (now >= ended && now - ended < 24 * 60 * 60_000) {
      try {
        await syncAttendance(w.id);
        r.attendanceSynced.push(w.id);
      } catch (err) {
        r.errors.push(`sync ${w.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ---- 2) Omnisend registration sweep (upcoming, next SWEEP_DAYS) -----------
  // Catches Zoom-native registrants and retries any failed instant pushes.
  for (const w of upcoming) {
    const info = infoFor(w);
    if (!hasOmnisend(info.brand)) continue;
    const start = info.startTime ? new Date(info.startTime).getTime() : null;
    if (!start || start < now || start - now > SWEEP_DAYS * 24 * 60 * 60_000) continue;
    try {
      const regs = await fetchRegistrants(w.id);
      for (const reg of regs) {
        const email = (reg.email ?? "").toLowerCase().trim();
        if (!email || logged.has(`${w.id}|omnisend_registered|${email}`)) continue;
        // Zoom's registrant listing carries each person's personal join_url.
        if (await pushRegistration(info, { email, firstName: reg.first_name, joinUrl: reg.join_url })) {
          mark(w.id, "omnisend_registered", email);
          r.omnisendRegistered++;
        }
      }
    } catch (err) {
      r.errors.push(`sweep ${w.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- 3) "webinar starting" events at T-15 (join link for the SMS flow) ----
  // Gated off on the daily-cron schedule — see STARTING_ENABLED above.
  for (const w of STARTING_ENABLED ? upcoming : []) {
    const info = infoFor(w);
    if (!hasOmnisend(info.brand)) continue;
    const start = info.startTime ? new Date(info.startTime).getTime() : null;
    if (!start || start <= now || start - now > STARTING_WINDOW_MS) continue;
    try {
      const regs = await fetchRegistrants(w.id);
      for (const reg of regs) {
        const email = (reg.email ?? "").toLowerCase().trim();
        if (!email || !reg.join_url || logged.has(`${w.id}|webinar_starting|${email}`)) continue;
        if (await pushStarting(info, { email, joinUrl: reg.join_url })) {
          mark(w.id, "webinar_starting", email);
          r.webinarStarting++;
        }
      }
    } catch (err) {
      r.errors.push(`starting ${w.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- 4) "webinar attended" events (after the post-webinar sync) -----------
  for (const w of past) {
    const info = infoFor(w);
    if (!hasOmnisend(info.brand)) continue;
    const ended = new Date(w.start_time).getTime() + (w.duration ?? 60) * 60_000;
    if (now < ended || now - ended >= 24 * 60 * 60_000) continue;
    try {
      const { data: att } = await sb
        .from("webinar_attendance")
        .select("email")
        .eq("webinar_id", w.id)
        .eq("attended", true)
        .limit(1000);
      const emails = (att ?? []).map((a) => a.email.toLowerCase()).filter((e) => !logged.has(`${w.id}|omnisend_attended|${e}`));
      if (emails.length === 0) continue;
      // Lifetime attended counts for the rolling property, one query.
      const counts = new Map<string, number>();
      const CHUNK = 200;
      for (let i = 0; i < emails.length; i += CHUNK) {
        const { data: rows } = await sb
          .from("webinar_attendance")
          .select("email")
          .in("email", emails.slice(i, i + CHUNK))
          .eq("attended", true)
          .limit(10000);
        for (const row of rows ?? []) {
          const e = row.email.toLowerCase();
          counts.set(e, (counts.get(e) ?? 0) + 1);
        }
      }
      for (const email of emails) {
        if (await pushAttended(info, { email, attendedCount: counts.get(email) ?? 1 })) {
          mark(w.id, "omnisend_attended", email);
          r.omnisendAttended++;
        }
      }
    } catch (err) {
      r.errors.push(`attended ${w.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Persist idempotency log.
  if (logRows.length > 0) {
    const CHUNK = 500;
    for (let i = 0; i < logRows.length; i += CHUNK) {
      await sb.from("webinar_send_log").upsert(logRows.slice(i, i + CHUNK), {
        onConflict: "webinar_id,send_type,email",
        ignoreDuplicates: true,
      });
    }
  }

  // ---- 5) Refresh the webinar_summary cache (dashboard revenue chips) -------
  let summaryError: string | undefined;
  try {
    const { metrics } = await computeAllWebinarMetrics();
    await writeSummaryCache(metrics);
  } catch (err) {
    summaryError = err instanceof Error ? err.message : String(err);
  }

  // ---- 6) Blog posts: link recaps found on the store, mark COMPLETE --------
  let blogPosts: BlogSyncResult | { error: string };
  try {
    blogPosts = await syncBlogPosts();
  } catch (err) {
    blogPosts = { error: err instanceof Error ? err.message : String(err) };
  }

  return NextResponse.json({ ok: true, ...r, summaryError, blogPosts });
}
