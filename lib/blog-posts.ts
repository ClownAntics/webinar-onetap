import { appSupabase } from "./supabase";
import type { Brand } from "./brands";
import type { WebinarStatus } from "./types";

/**
 * Blog-post auto-link.
 *
 * After a webinar the recap gets written as a blog post on the brand's
 * Shopify store. Nobody should have to come back here and tick that off, so
 * the app looks for the post itself: when it finds one it saves the link on
 * the webinar (webinar_config.blog_url) and marks the webinar COMPLETE. Until
 * then the webinar sits in AWAITING BLOG POST under "Needs attention" — which
 * now means a post is genuinely missing.
 *
 * Runs when the admin dashboard is opened and from the daily cron.
 *
 * Where the posts come from:
 *  - FacePaint:   the store's public Atom feed (live, no credentials).
 *  - Clownantics: the OneStack mirror of the store's articles (ca_articles).
 *  - CareerLearning: no blog — past webinars are simply marked COMPLETE.
 */

export interface Article {
  title: string;
  url: string;
  publishedAt: string; // ISO
}

const FACEPAINT_FEED = "https://www.facepaint.com/blogs/facepaint-blog.atom";
const CLOWNANTICS_BLOG_BASE = "https://www.clownantics.com/blogs";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A recap is posted after the webinar — usually next day, allow two weeks. */
const WINDOW_DAYS = 14;
/** Small allowance for a post published just before the session ends. */
const EARLY_MS = 6 * 60 * 60 * 1000;

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();

/** Parse a Shopify blog Atom feed into articles. */
export function parseAtom(xml: string): Article[] {
  const out: Article[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const title = e.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1];
    const url = e.match(/<link[^>]*href="([^"]+)"/)?.[1];
    const published = e.match(/<published>([^<]+)<\/published>/)?.[1];
    if (!title || !url || !published) continue;
    out.push({ title: decode(title), url: decode(url), publishedAt: new Date(published).toISOString() });
  }
  return out;
}

async function facepaintArticles(): Promise<Article[]> {
  const res = await fetch(FACEPAINT_FEED, {
    headers: { Accept: "application/atom+xml" },
    // Shared across requests for 10 minutes so opening the dashboard doesn't
    // re-download the feed every time.
    next: { revalidate: 600 },
  });
  if (!res.ok) throw new Error(`facepaint blog feed ${res.status}`);
  return parseAtom(await res.text());
}

async function clownanticsArticles(): Promise<Article[]> {
  const sb = appSupabase();
  const [{ data: blogs, error: bErr }, { data: arts, error: aErr }] = await Promise.all([
    sb.from("ca_blogs").select("id, handle"),
    sb
      .from("ca_articles")
      .select("title, handle, blog_id, published_at, deleted_at")
      .not("published_at", "is", null)
      .is("deleted_at", null)
      .order("published_at", { ascending: false })
      .limit(200),
  ]);
  if (bErr) throw new Error(`ca_blogs: ${bErr.message}`);
  if (aErr) throw new Error(`ca_articles: ${aErr.message}`);
  const blogHandle = new Map<string, string>((blogs ?? []).map((b) => [String(b.id), b.handle as string]));
  return (arts ?? []).flatMap((a) => {
    const bh = blogHandle.get(String(a.blog_id));
    if (!bh || !a.handle || !a.title) return [];
    return [
      {
        title: a.title as string,
        url: `${CLOWNANTICS_BLOG_BASE}/${bh}/${a.handle}`,
        publishedAt: new Date(a.published_at as string).toISOString(),
      },
    ];
  });
}

/** Brands whose webinars get a recap blog post. */
const ARTICLE_SOURCES: Partial<Record<Brand, () => Promise<Article[]>>> = {
  facepaint: facepaintArticles,
  clownantics: clownanticsArticles,
};

// Words that appear in nearly every title and so say nothing about a match.
const STOP = new Set([
  "with", "webinar", "design", "designs", "face", "painting", "paint", "the", "on", "and", "a", "an",
  "of", "for", "your", "to", "in", "masterclass", "class", "master", "quick", "free", "live",
]);

/** Significant words of a title: lowercased, accents stripped, plurals trimmed. */
export function titleTokens(s: string): Set<string> {
  const words = s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[-'’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .filter((w) => !STOP.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w))
    .filter((w) => !STOP.has(w));
  return new Set(words);
}

/**
 * The blog post for a webinar: published within two weeks after it, sharing at
 * least two significant title words (topic and/or presenter). Best overlap
 * wins; ties go to the post published soonest after the webinar.
 */
export function matchArticle(
  webinar: { title: string; startTime: string },
  articles: Article[],
  taken: Set<string> = new Set()
): Article | null {
  const start = new Date(webinar.startTime).getTime();
  const want = titleTokens(webinar.title);
  let best: { a: Article; score: number; gap: number } | null = null;
  for (const a of articles) {
    if (taken.has(a.url)) continue;
    const gap = new Date(a.publishedAt).getTime() - start;
    if (gap < -EARLY_MS || gap > WINDOW_DAYS * DAY_MS) continue;
    let score = 0;
    for (const t of titleTokens(a.title)) if (want.has(t)) score++;
    if (score < 2) continue;
    if (!best || score > best.score || (score === best.score && gap < best.gap)) best = { a, score, gap };
  }
  return best?.a ?? null;
}

interface PendingRow {
  webinar_id: string;
  display_title: string | null;
  zoom_topic: string | null;
  start_time: string | null;
  brand: Brand | null;
  status: WebinarStatus | null;
  blog_url: string | null;
}

export interface BlogSyncResult {
  checked: number;
  linked: { webinarId: string; url: string }[];
  completedNoBlog: string[];
  stillMissing: string[];
  errors: string[];
}

/**
 * Find blog posts for past webinars that are waiting on one. Best-effort and
 * idempotent: a failure to reach a blog source leaves those webinars waiting.
 */
export async function syncBlogPosts(): Promise<BlogSyncResult> {
  const result: BlogSyncResult = { checked: 0, linked: [], completedNoBlog: [], stillMissing: [], errors: [] };
  const sb = appSupabase();
  const nowIso = new Date().toISOString();

  // READY + date passed is what the dashboard shows as AWAITING BLOG POST.
  const { data, error } = await sb
    .from("webinar_config")
    .select("webinar_id, display_title, zoom_topic, start_time, brand, status, blog_url")
    .in("status", ["READY", "AWAITING_BLOG_POST"])
    .lt("start_time", nowIso)
    .order("start_time");
  if (error) throw new Error(`webinar_config read failed: ${error.message}`);
  const pending = (data ?? []) as PendingRow[];
  result.checked = pending.length;
  if (pending.length === 0) return result;

  // Posts already linked to some webinar can't be claimed by another.
  const { data: linkedRows } = await sb.from("webinar_config").select("blog_url").not("blog_url", "is", null);
  const taken = new Set<string>((linkedRows ?? []).map((r) => r.blog_url as string).filter(Boolean));

  const articlesByBrand = new Map<Brand, Article[] | null>();
  const articlesFor = async (brand: Brand): Promise<Article[] | null> => {
    if (articlesByBrand.has(brand)) return articlesByBrand.get(brand)!;
    let list: Article[] | null = null;
    try {
      list = await ARTICLE_SOURCES[brand]!();
    } catch (err) {
      result.errors.push(`${brand}: ${err instanceof Error ? err.message : String(err)}`);
    }
    articlesByBrand.set(brand, list);
    return list;
  };

  for (const w of pending) {
    const brand = (w.brand ?? "facepaint") as Brand;

    // No blog for this brand — nothing to wait for.
    if (!ARTICLE_SOURCES[brand]) {
      const { error: upErr } = await sb.from("webinar_config").update({ status: "COMPLETE" }).eq("webinar_id", w.webinar_id);
      if (upErr) result.errors.push(`${w.webinar_id}: ${upErr.message}`);
      else result.completedNoBlog.push(w.webinar_id);
      continue;
    }

    // A link someone already saved is enough.
    let url = w.blog_url?.trim() || null;
    if (!url) {
      const articles = await articlesFor(brand);
      if (!articles || !w.start_time) {
        result.stillMissing.push(w.webinar_id);
        continue;
      }
      const titles = [w.display_title, w.zoom_topic].filter(Boolean) as string[];
      const hit =
        titles.map((t) => matchArticle({ title: t, startTime: w.start_time! }, articles, taken)).find(Boolean) ?? null;
      url = hit?.url ?? null;
    }
    if (!url) {
      result.stillMissing.push(w.webinar_id);
      continue;
    }

    const { error: upErr } = await sb
      .from("webinar_config")
      .update({ blog_url: url, status: "COMPLETE" })
      .eq("webinar_id", w.webinar_id);
    if (upErr) {
      result.errors.push(`${w.webinar_id}: ${upErr.message}`);
      continue;
    }
    taken.add(url);
    result.linked.push({ webinarId: w.webinar_id, url });
  }
  return result;
}
