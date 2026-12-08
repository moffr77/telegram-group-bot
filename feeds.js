// feeds.js
// YouTube channel feeds: turn a channel id or @handle into a channel, read the
// channel's public RSS feed, and work out which videos are new since the last
// one we posted. No API key: this is the same feed a browser would read.

const FEED_URL = "https://www.youtube.com/feeds/videos.xml?channel_id=";
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^@?([A-Za-z0-9._-]{2,40})$/;

function decodeEntities(value) {
  return String(value == null ? "" : value)
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Accepts a raw channel id, a channel URL, or an @handle and returns what it
 * found: { channelId } when we already know the id, { handle } otherwise.
 */
export function parseChannelInput(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return null;
  if (CHANNEL_ID.test(value)) return { channelId: value };

  const fromUrl = value.match(/youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/i);
  if (fromUrl) return { channelId: fromUrl[1] };
  const handleUrl = value.match(/youtube\.com\/@([A-Za-z0-9._-]{2,40})/i);
  if (handleUrl) return { handle: handleUrl[1] };
  const legacyUrl = value.match(/youtube\.com\/(?:c|user)\/([A-Za-z0-9._-]{2,40})/i);
  if (legacyUrl) return { handle: legacyUrl[1] };

  const bare = value.match(HANDLE);
  if (bare) return { handle: bare[1] };
  return null;
}

export function feedUrl(channelId) {
  return `${FEED_URL}${encodeURIComponent(channelId)}`;
}

/** Reads the RSS XML into { title, videos: [{ id, title, link, published }] }. */
export function parseFeed(xml) {
  const text = String(xml || "");
  const channelTitle = decodeEntities((text.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").trim();
  const videos = [];
  const entries = text.split("<entry>").slice(1);
  for (const entry of entries) {
    const id = ((entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || "").trim();
    if (!id) continue;
    const title = decodeEntities((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").trim();
    const published = ((entry.match(/<published>([^<]+)<\/published>/) || [])[1] || "").trim();
    const link = ((entry.match(/<link rel="alternate" href="([^"]+)"/) || [])[1] || "").trim();
    videos.push({ id, title, published, link: link || `https://www.youtube.com/watch?v=${id}` });
  }
  return { title: channelTitle, videos };
}

export async function fetchFeed(channelId, { timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(feedUrl(channelId), {
      headers: { "user-agent": "telegram-group-bot/2 (+feed reader)", accept: "application/xml,text/xml,*/*" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const xml = await res.text();
    const feed = parseFeed(xml);
    if (!feed.videos.length && !feed.title) return null;
    return feed;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Looks up a channel page to find the UC... id behind an @handle. */
export async function resolveHandle(handle, { timeoutMs = 8000 } = {}) {
  const clean = String(handle || "").replace(/^@/, "");
  if (!clean) return null;
  for (const url of [`https://www.youtube.com/@${clean}`, `https://www.youtube.com/c/${clean}`]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; telegram-group-bot/2; +feed reader)",
          "accept-language": "en-US,en;q=0.9",
        },
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const html = await res.text();
      const found =
        (html.match(/"channelId":"(UC[A-Za-z0-9_-]{22})"/) || [])[1] ||
        (html.match(/<meta itemprop="identifier" content="(UC[A-Za-z0-9_-]{22})"/) || [])[1] ||
        (html.match(/channel_id=(UC[A-Za-z0-9_-]{22})/) || [])[1];
      if (found) return found;
    } catch {
      /* try the next URL shape */
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * Resolves any accepted input to a channel with its feed already read.
 * @returns {Promise<null|{id:string,title:string,handle:string,lastVideoId:string}>}
 */
export async function resolveChannel(input) {
  const parsed = parseChannelInput(input);
  if (!parsed) return null;
  let channelId = parsed.channelId || "";
  if (!channelId && parsed.handle) channelId = await resolveHandle(parsed.handle);
  if (!channelId || !CHANNEL_ID.test(channelId)) return null;
  const feed = await fetchFeed(channelId);
  if (!feed) return null;
  return {
    id: channelId,
    title: feed.title || channelId,
    handle: parsed.handle || "",
    lastVideoId: feed.videos.length ? feed.videos[0].id : "",
  };
}

/**
 * Which videos should be posted now.
 *
 * `videos` comes newest first from the feed. When we already posted one, every
 * video above it is new. On a first look (or when the last one has rolled off
 * the feed) only a very recent video is posted, so adding a channel does not
 * dump its backlog into the group.
 *
 * @returns {{videos: Array, nextLastId: string}}
 */
export function pickNewVideos(videos, lastVideoId, { max = 5, freshWindowMs = 6 * 60 * 60 * 1000 } = {}) {
  const list = Array.isArray(videos) ? videos : [];
  if (!list.length) return { videos: [], nextLastId: lastVideoId || "" };
  const newest = list[0];
  const isFresh = (video, windowMs) => {
    const at = Date.parse(video.published || "");
    if (!Number.isFinite(at)) return false;
    return Date.now() - at <= windowMs;
  };

  if (!lastVideoId) {
    return { videos: isFresh(newest, freshWindowMs) ? [newest] : [], nextLastId: newest.id };
  }

  const index = list.findIndex((video) => video.id === lastVideoId);
  if (index === 0) return { videos: [], nextLastId: newest.id };
  if (index > 0) {
    const fresh = list.slice(0, index).reverse();
    return { videos: fresh.slice(-max), nextLastId: newest.id };
  }
  // The last video we posted is no longer in the feed.
  return {
    videos: isFresh(newest, 60 * 60 * 1000) ? [newest] : [],
    nextLastId: newest.id,
  };
}
