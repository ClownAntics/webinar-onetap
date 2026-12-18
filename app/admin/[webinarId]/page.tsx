import Link from "next/link";
import LoginGate from "../login-gate";
import { getEmployee } from "@/lib/auth";
import StatusPill from "../status-pill";
import SetupPanel from "./setup-panel";
import CopyButton from "./copy-button";
import { appSupabase, fetchAllRows } from "@/lib/supabase";
import { getWebinar, getRegistrantQuestions, getTrackingSources, type TrackingSource , fetchRegistrants } from "@/lib/zoom";
import { cleanWebinarTitle } from "@/lib/format";
import { topDesigns } from "@/lib/answers";
import { computeOneWebinarMetrics, ATTRIBUTION_DAYS } from "@/lib/reporting";
import { computeFunnel, type ChannelFunnel, type VisitRow } from "@/lib/funnel";
import { STATUS_META, autoAdjust } from "@/lib/status";
import { env } from "@/lib/env";
import { BRAND_LABELS } from "@/lib/brands";
import { publicUrlFor } from "@/lib/brands";
import type { WebinarConfig, WebinarMetrics, WebinarStatus } from "@/lib/types";

export const dynamic = "force-dynamic";
// Revenue block reads full attendance history for lifetime segmentation.
export const maxDuration = 60;

interface RegEvent {
  email: string;
  source: string | null;
  question_answer: string | null;
  status: string | null;
  ts: string;
}
interface AttRow {
  email: string;
  attended: boolean;
}

interface Detail {
  config: WebinarConfig | null;
  /** Landing-page loads (the app's own beacon, bot-filtered), one row each. */
  visits: VisitRow[];
  /** Everyone on Zoom's registrant list, lowercased — any registration route. */
  zoomRegEmails: string[];
  topic: string;
  rawTopic: string | null;
  startTime: string | null;
  zoomAgenda?: string;
  zoomQuestion?: string;
  zoomBanner?: string;
  trackingSources: TrackingSource[];
  /** Custom-question answers from Zoom-native registrants (not via the app). */
  zoomAnswers: { email: string; answer: string }[];
  regEvents: RegEvent[];
  attendance: AttRow[];
  dbError?: string;
}

async function loadDetail(webinarId: string): Promise<Detail> {
  let config: WebinarConfig | null = null;
  let regEvents: RegEvent[] = [];
  let attendance: AttRow[] = [];
  let visits: VisitRow[] = [];
  let dbError: string | undefined;

  try {
    const sb = appSupabase();
    const [cfg, re, att] = await Promise.all([
      sb.from("webinar_config").select("*").eq("webinar_id", webinarId).maybeSingle<WebinarConfig>(),
      fetchAllRows<RegEvent>((from, to) =>
        sb.from("webinar_reg_events").select("email, source, question_answer, status, ts").eq("webinar_id", webinarId).order("id").range(from, to)
      ),
      fetchAllRows<AttRow>((from, to) =>
        sb.from("webinar_attendance").select("email, attended").eq("webinar_id", webinarId).order("id").range(from, to)
      ),
    ]);
    config = cfg.data ?? null;
    regEvents = re;
    attendance = att;
    // Landing-page visits (denominator for conversion). Table arrives with
    // migration 0005 — degrade to 0 until then.
    try {
      visits = await fetchAllRows<VisitRow>((from, to) =>
        sb.from("webinar_visits").select("source, email, ts").eq("webinar_id", webinarId).order("id").range(from, to)
      );
    } catch {
      visits = [];
    }
  } catch (err) {
    dbError = err instanceof Error ? err.message : String(err);
  }

  const [zw, questions, trackingSources, zoomRegs] = await Promise.all([
    getWebinar(webinarId).catch(() => null),
    getRegistrantQuestions(webinarId).catch(() => [] as string[]),
    getTrackingSources(webinarId).catch(() => [] as TrackingSource[]),
    fetchRegistrants(webinarId).catch(() => []),
  ]);

  // Zoom-native registrants answer the same custom question, but their answers
  // live only in Zoom. "-" is the app's own placeholder for required-question
  // retries — never a real answer.
  const zoomAnswers = zoomRegs.flatMap((r) =>
    (r.custom_questions ?? [])
      .map((q) => (q.value ?? "").trim())
      .filter((v) => v && v !== "-")
      .map((answer) => ({ email: r.email.toLowerCase(), answer }))
  );
  // Zoom's API doesn't expose the registration-page banner image (branding is
  // web-UI only, and the page's og:image is just the FP logo), so we don't
  // auto-fill the banner — it's uploaded via Supabase Storage instead.
  const zoomBanner = undefined;

  return {
    config,
    visits,
    zoomRegEmails: zoomRegs.map((r) => (r.email ?? "").toLowerCase().trim()).filter(Boolean),
    topic: config?.display_title ?? config?.zoom_topic ?? zw?.topic ?? webinarId,
    rawTopic: zw?.topic ?? config?.zoom_topic ?? null,
    startTime: config?.start_time ?? zw?.start_time ?? null,
    zoomAgenda: zw?.agenda || undefined,
    zoomQuestion: questions[0] || undefined,
    zoomBanner,
    trackingSources,
    zoomAnswers,
    regEvents,
    attendance,
    dbError,
  };
}

export default async function WebinarDetail({
  params,
}: {
  params: Promise<{ webinarId: string }>;
}) {
  const { webinarId } = await params;
  const auth = await getEmployee();
  if (auth.reason !== "ok") return <LoginGate reason={auth.reason} email={auth.email} />;

  const d = await loadDetail(webinarId);

  // Registration stats from Zoom's tracking sources — the accurate numbers
  // (the app DB only sees people who registered through the app).
  const zoomVisitors = d.trackingSources.reduce((s, x) => s + x.visitor_count, 0);
  const registered = d.trackingSources.reduce((s, x) => s + x.registration_count, 0);
  // Show all channels (incl. SMS at 0), highest registrations first.
  const sources = [...d.trackingSources].sort((a, b) => b.registration_count - a.registration_count);

  // App answers first, then Zoom-native ones from emails the app hasn't seen
  // (the app copy wins on overlap — same person, same answer, fresher casing).
  const appAnswers = d.regEvents
    .filter((r) => r.question_answer && r.question_answer.trim())
    .map((r) => ({ email: r.email, answer: r.question_answer!.trim() }));
  const appAnswerEmails = new Set(appAnswers.map((a) => a.email.toLowerCase()));
  const answers = [
    ...appAnswers,
    ...d.zoomAnswers.filter((a) => !appAnswerEmails.has(a.email)),
  ];

  // One-tap (app) registrations — Zoom's tracking counts can't see these.
  // Conversion per channel, from the app's own visit + registration logs.
  // Zoom's tracking block below only sees Zoom's tracked links; this is the
  // honest per-channel picture for one-tap traffic.
  // Counted in people, not page loads: return visits by people who had
  // already registered are left out, and anyone registered by any route
  // (Zoom's own page included) counts as registered. See lib/funnel.ts.
  const funnel = computeFunnel(d.visits, d.regEvents, [
    ...d.zoomRegEmails,
    ...d.attendance.map((a) => a.email),
  ], d.startTime);
  const channels = funnel.channels
    // Hide typo'd src tags (a stray "uauzi" with one visit) — noise, not a channel.
    .filter((c) => c.registrations > 0 || c.visits >= 5)
    .sort((x, y) => y.registrations - x.registrations);

  // The most-requested themes, distilled from the free-text answers.
  const topRequests = topDesigns(answers.map((a) => a.answer), 6);

  const oneTapUnique = new Set(
    d.regEvents.filter((r) => r.status === "success" && r.source !== "backfill").map((r) => r.email.toLowerCase())
  ).size;

  const oneTapEmails = new Set(
    d.regEvents.filter((r) => r.status === "success" && r.source !== "backfill").map((r) => r.email.toLowerCase().trim())
  );

  const attended = d.attendance.filter((a) => a.attended).length;
  const hasAttendance = d.attendance.length > 0;
  // Registered, reconciled to ONE number. After the webinar the attendance
  // table (one row per registrant, plus walk-ins) is what Trends reports, so
  // use it. Before that, Zoom's registrant list — it already contains the
  // one-tap registrants, so adding one-tap on top would double count. The old
  // "Zoom-tracked + one-tap" sum is only a fallback when Zoom is unreachable.
  const registeredTotal = hasAttendance
    ? d.attendance.length
    : d.zoomRegEmails.length > 0
      ? new Set(d.zoomRegEmails).size
      : registered + oneTapUnique;
  // Show rate is attended ÷ everyone registered. (It used to divide by Zoom's
  // tracked-link registrations only — 0 for an all-one-tap webinar, so 0%.)
  const showRate = hasAttendance ? Math.round((attended / d.attendance.length) * 100) : 0;
  // Why "Registered" and "One-tap" differ.
  const attendanceEmails = new Set(d.attendance.map((a) => a.email.toLowerCase().trim()));
  const notOneTap = hasAttendance ? [...attendanceEmails].filter((e) => !oneTapEmails.has(e)).length : 0;
  const oneTapNotListed = hasAttendance ? [...oneTapEmails].filter((e) => !attendanceEmails.has(e)).length : 0;

  const endPassed = d.startTime ? Date.now() > new Date(d.startTime).getTime() : false;
  const storedStatus: WebinarStatus = d.config?.status ?? "NEEDS_SETUP";
  const status = autoAdjust(storedStatus, { answersCount: answers.length, endPassed });

  // Revenue block (§4a) — past webinars with attendance + sales configured.
  // CareerLearning has no attributable-revenue model (their sales are not in
  // TeamDesk and never will be) — hide the block instead of showing $0.
  const revenueApplies = (d.config?.brand ?? "facepaint") !== "careerlearning";
  let metrics: WebinarMetrics | null = null;
  let metricsError: string | undefined;
  if (hasAttendance && revenueApplies) {
    try {
      metrics = await computeOneWebinarMetrics(webinarId);
    } catch (err) {
      metricsError = err instanceof Error ? err.message : String(err);
    }
  }

  // The 7-day sales window is still open for a recent webinar — the buyer
  // count will keep rising, so say so rather than let it read as final.
  const windowOpen = d.startTime
    ? Date.now() < new Date(d.startTime).getTime() + (ATTRIBUTION_DAYS + 1) * 24 * 60 * 60 * 1000
    : false;
  const pct1 = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 1000) / 10}%` : "—");

  // Merge-tag link WITHOUT ?src= — the Setup panel appends the chosen channel
  // so it can't be left on a stale value.
  // NOTE: snake_case tags. README-build-v3 specified [[contact.firstName]], but
  // the links Yumer actually sent used [[contact.first_name]] and expanded
  // correctly across 173 registrations (2026-08-17) — camelCase is unproven.
  // Links carry the BRAND's domain, so a Clownantics webinar never ships a
  // facepaint.com link (and vice versa).
  const publicBase = publicUrlFor(d.config?.brand, env.siteUrl);
  const omnisendLink = `${publicBase}/w/${webinarId}?e=[[contact.email]]&fn=[[contact.first_name]]&ln=[[contact.last_name]]`;

  return (
    <main style={{ minHeight: "100vh", background: "#f5f4f0", color: "#2f302f" }}>
      <header style={{ background: "#2f302f", color: "#fff", padding: "14px 20px", display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
        <Link href="/admin" style={{ color: "#FCD700", fontWeight: 700 }}>← All webinars</Link>
        <span style={{ fontWeight: 800, fontSize: 17 }}>{d.topic}</span>
        <span style={{ background: "rgba(255,255,255,0.15)", borderRadius: 999, padding: "3px 10px", fontSize: 11.5, fontWeight: 700 }}>
          {BRAND_LABELS[d.config?.brand ?? "facepaint"]}
        </span>
        <StatusPill status={status} />
        {d.startTime && (
          <span style={{ color: "#bbb", fontSize: 12.5 }}>
            {new Date(d.startTime).toLocaleString("en-US", { timeZone: "America/New_York" })} ET
          </span>
        )}
      </header>

      <div style={{ maxWidth: 1040, margin: "0 auto", padding: 24 }}>
        <div style={{ background: "#FFF6D6", color: "#8a6d00", borderRadius: 8, padding: "8px 12px", fontSize: 13, marginBottom: 16 }}>
          → {STATUS_META[status].hint}
          {d.config?.blog_url && (
            <>
              {" "}
              <a href={d.config.blog_url} target="_blank" rel="noreferrer" style={{ color: "#0C84A4", fontWeight: 700 }}>
                View blog post ↗
              </a>
            </>
          )}
        </div>

        {d.dbError && (
          <div style={{ background: "#FBE3E4", color: "#B41F24", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>
            App Supabase not reachable ({d.dbError}). Setup + stats need SUPABASE_URL / SUPABASE_SERVICE_KEY.
          </div>
        )}

        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
          {/* Setup (left) */}
          <div style={{ flex: "1 1 380px", minWidth: 320 }}>
            <SetupPanel
              webinarId={webinarId}
              brand={d.config?.brand ?? "facepaint"}
              baseLink={`${publicBase}/w/${webinarId}`}
              display_title={d.config?.display_title ?? (cleanWebinarTitle(d.rawTopic) || d.topic)}
              question_text={d.config?.question_text ?? d.zoomQuestion ?? ""}
              agenda={d.config?.agenda ?? d.zoomAgenda ?? ""}
              banner_url={d.config?.banner_url ?? d.zoomBanner ?? ""}
              status={status}
              omnisendLink={omnisendLink}
            />
          </div>

          {/* Stats + Answers (right) */}
          <div style={{ flex: "1 1 380px", minWidth: 320, display: "flex", flexDirection: "column", gap: 16 }}>
            <section style={card}>
              <div style={cardTitle}>Stats</div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <StatTile label="Registered" value={registeredTotal} />
                {oneTapUnique > 0 && <StatTile label="⚡ One-tap" value={oneTapUnique} />}
                {funnel.knownVisitors > 0 && <StatTile label="Unique visitors" value={funnel.knownVisitors} />}
                {funnel.conversion !== null && (
                  <StatTile label="Conversion" value={`${funnel.conversion}%`} tone="green" />
                )}
                {funnel.anonymousVisits > 0 && <StatTile label="Anonymous visits" value={funnel.anonymousVisits} />}
                {funnel.returningRegistrants > 0 && (
                  <StatTile label="Returning registrants" value={funnel.returningRegistrants} />
                )}
                {zoomVisitors > 0 && <StatTile label="Zoom visitors" value={zoomVisitors} />}
                {hasAttendance && <StatTile label="Attended" value={attended} tone="green" />}
                {hasAttendance && <StatTile label="Show rate" value={`${showRate}%`} tone="green" />}
                {metrics && metrics.totalAttended > 0 && (
                  <StatTile
                    label={windowOpen ? "Attendees who bought (so far)" : "Attendees who bought"}
                    value={`${metrics.attendeesWhoBoughtWithinWindow} · ${pct1(metrics.attendeesWhoBoughtWithinWindow, metrics.totalAttended)}`}
                    tone="green"
                  />
                )}
              </div>

              {funnel.pageLoads > 0 && (
                <div style={{ fontSize: 12, color: "#777", lineHeight: 1.5 }}>
                  Conversion = unique visitors who registered ÷ unique visitors ({funnel.knownRegistered} of{" "}
                  {funnel.knownVisitors}). Unique visitors are people we can identify, counted once.{" "}
                  {funnel.knownNotRegistered.length > 0 && (
                    <>
                      <b>{funnel.knownNotRegistered.length}</b> clicked but didn&apos;t register.{" "}
                    </>
                  )}
                  Left out of the rate: {funnel.returnVisits.toLocaleString()} return visits by people already
                  registered, and {funnel.anonymousVisits.toLocaleString()} anonymous visits (page loads with no
                  email, mostly website and social links)
                  {funnel.lateVisits > 0 && <>, and {funnel.lateVisits.toLocaleString()} visits after the webinar started</>}
                  . {funnel.pageLoads.toLocaleString()} page loads in all.
                </div>
              )}
              {hasAttendance && (notOneTap > 0 || oneTapNotListed > 0) && (
                <div style={{ fontSize: 12, color: "#777", lineHeight: 1.5 }}>
                  Registered {registeredTotal} vs one-tap {oneTapUnique}: {notOneTap} registered on Zoom&apos;s own page
                  or joined without registering
                  {oneTapNotListed > 0 && <>; {oneTapNotListed} one-tap registrant{oneTapNotListed === 1 ? " is" : "s are"} not on Zoom&apos;s list (host or removed)</>}
                  .
                </div>
              )}

              <ChannelBlock channels={channels} />

              <TrackingSourcesBlock sources={sources} />

              {metrics && <RevenueBlock m={metrics} />}
              {metricsError && (
                <div style={{ fontSize: 12, color: "#999" }}>
                  Revenue: sales mirror not reachable ({metricsError}).
                </div>
              )}
              {!hasAttendance && (
                <div style={{ fontSize: 12.5, color: "#999" }}>
                  {revenueApplies
                    ? "Attendance + revenue appear after the webinar (via attendance-sync)."
                    : "Attendance appears after the webinar (via attendance-sync)."}
                </div>
              )}
            </section>

            <section style={card}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div style={cardTitle}>What customers want to see ({answers.length})</div>
                {answers.length > 0 && (
                  <CopyButton
                    text={answers.map((a) => `${a.email} — "${a.answer}"`).join("\n")}
                    label="Copy all answers"
                    bg="#fff"
                    fg="#2f302f"
                  />
                )}
              </div>
              {topRequests.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", margin: "8px 0 10px" }}>
                  <span style={{ fontSize: 11.5, color: "#777", fontWeight: 700 }}>Top requests:</span>
                  {topRequests.map((t) => (
                    <span key={t} style={{ background: "#E3F1FA", color: "#0C84A4", borderRadius: 999, padding: "3px 10px", fontSize: 12.5, fontWeight: 700 }}>
                      {t}
                    </span>
                  ))}
                </div>
              )}
              {answers.length === 0 ? (
                <div style={{ fontSize: 13, color: "#999" }}>Answers appear here as people register.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 320, overflowY: "auto" }}>
                  {answers.map((a, i) => (
                    <div key={i} style={{ background: "#F5F4F0", borderRadius: 10, padding: "8px 12px", fontSize: 13 }}>
                      <span style={{ color: "#888" }}>{a.email}</span> — “{a.answer}”
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}

/* ---------- presentational bits ---------- */

const card: React.CSSProperties = { background: "#fff", borderRadius: 16, border: "1px solid #eee", padding: 20, display: "flex", flexDirection: "column", gap: 14 };
const cardTitle: React.CSSProperties = { fontWeight: 800, fontSize: 15 };

function StatTile({ label, value, tone }: { label: string; value: number | string; tone?: "green" }) {
  return (
    <div style={{ background: tone === "green" ? "#E8F5E1" : "#F0EEE9", borderRadius: 12, padding: "12px 16px", minWidth: 92 }}>
      <div style={{ fontSize: 24, fontWeight: 900, color: tone === "green" ? "#3c7d2b" : "#2f302f" }}>{value}</div>
      <div style={{ fontSize: 11.5, color: "#777", fontWeight: 700 }}>{label}</div>
    </div>
  );
}

/**
 * Visitors -> registrations -> conversion per channel, from the app's own logs.
 * Visits are bot-filtered (the beacon needs a real browser), so these rates are
 * honest in a way Omnisend's click counts are not.
 */
function ChannelBlock({
  channels,
}: {
  channels: ChannelFunnel[];
}) {
  if (channels.length === 0) return null;
  const label = (k: string) => (k === "sms" ? "SMS" : k.charAt(0).toUpperCase() + k.slice(1));
  return (
    <div>
      <div style={{ fontSize: 11.5, color: "#777", fontWeight: 700, marginBottom: 6 }}>
        By channel (one-tap) — visitors → registrations (return visits left out; anonymous visits count as visitors)
      </div>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
        <tbody>
          {channels.map((c) => (
            <tr key={c.name} style={{ borderTop: "1px solid #f0eee9" }}>
              <td style={{ padding: "5px 0", fontWeight: 700 }}>{label(c.name)}</td>
              <td style={{ padding: "5px 0", textAlign: "right", color: "#777" }}>{c.visitors.toLocaleString()} visitors</td>
              <td style={{ padding: "5px 0 5px 12px", textAlign: "right" }}>
                <b>{c.registrations.toLocaleString()}</b> <span style={{ color: "#777" }}>reg</span>
              </td>
              <td style={{ padding: "5px 0 5px 12px", textAlign: "right", fontWeight: 800, color: c.rate === null ? "#999" : c.rate >= 40 ? "#3c7d2b" : c.rate >= 20 ? "#8a6d1f" : "#b02a2a" }}>
                {c.rate === null ? "—" : `${c.rate}%`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TrackingSourcesBlock({ sources }: { sources: TrackingSource[] }) {
  if (sources.length === 0) {
    return <div style={{ fontSize: 12.5, color: "#999" }}>No source data from Zoom yet.</div>;
  }
  const max = Math.max(...sources.map((s) => s.registration_count), 1);
  return (
    <div>
      <div style={{ fontSize: 11.5, color: "#777", fontWeight: 700, marginBottom: 6 }}>Zoom-tracked links (native registration page only)</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {sources.map((s) => (
          <div key={s.source_name} style={{ fontSize: 12.5 }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>{s.source_name}</span>
              <span style={{ color: "#777" }}>
                <b style={{ color: "#2f302f" }}>{s.registration_count}</b> reg · {s.visitor_count} visitors
              </span>
            </div>
            <div style={{ height: 6, background: "#eee", borderRadius: 999, marginTop: 3, overflow: "hidden" }}>
              <div style={{ width: `${(s.registration_count / max) * 100}%`, height: "100%", background: "#0C84A4" }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function RevenueBlock({ m }: { m: WebinarMetrics }) {
  const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const rows: [string, string][] = [
    ...(m.isMasterclass
      ? ([["Ticket sales", `${m.tickets} · ${usd(m.ticketRevenue)}`]] as [string, string][])
      : []),
    ["Total revenue (7 days)", usd(m.totalRevenueWithinWindow)],
    ["Revenue / attendee", usd(m.revenuePerAttendee)],
    ["Revenue / registrant", usd(m.revenuePerRegistrant)],
    ["Attendees who bought", `${m.attendeesWhoBoughtWithinWindow} of ${m.totalAttended} (${m.conversionRateAttendees}%)`],
    ["No-shows who bought", `${m.noShowsWhoBoughtWithinWindow} of ${m.totalNoShows} (${m.conversionRateNoShows}%)`],
    ["New / Reactivated / Active", `${m.newCustomersCount} / ${m.reactivatedCount} / ${m.activeCount}`],
    ["New attendees", String(m.newAttendees)],
    ["VIP attendees", String(m.vipAttendees)],
  ];
  return (
    <div style={{ borderTop: "1px solid #eee", paddingTop: 12 }}>
      <div style={{ fontWeight: 800, fontSize: 13, marginBottom: 8 }}>Revenue — 7-day attribution (§4a)</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, background: "#F5F4F0", borderRadius: 8, padding: "6px 10px" }}>
            <span style={{ color: "#777" }}>{k}</span>
            <span style={{ fontWeight: 700 }}>{v}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
