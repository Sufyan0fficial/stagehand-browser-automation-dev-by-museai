// Regional research: news, food/restaurant content, and news videos for
// the profile's configured region, collected from public sources
// (Google News RSS) and presented in the app for the user's review.
// Nothing here interacts with Facebook content or advertisements;
// sharing requires explicit user approval and is completed manually.

const REGION_NAMES = {
  "US West": "California, USA",
  "US Silicon Valley": "Silicon Valley, California",
  "US Los Angeles": "Los Angeles, California",
  "US Seattle": "Seattle, Washington",
  "US Las Vegas": "Las Vegas, Nevada",
  "US Denver": "Denver, Colorado",
  "US Texas": "Texas, USA",
  "US Houston": "Houston, Texas",
  "US Chicago": "Chicago, Illinois",
  "US Miami": "Miami, Florida",
  "US Atlanta": "Atlanta, Georgia",
  "US Washington DC": "Washington, DC",
  "US New York": "New York, USA",
  "US Trenton": "Trenton, New Jersey",
  "UK London": "London, UK",
  "UK Manchester": "Manchester, UK",
  "UK Southampton": "Southampton, UK",
  "DE Frankfurt": "Frankfurt, Germany",
  "DE Berlin": "Berlin, Germany",
  "IT Milano": "Milan, Italy",
  "ES Madrid": "Madrid, Spain",
  "Canada Montreal": "Montreal, Canada",
  "Australia Sydney": "Sydney, Australia",
  "Australia Melbourne": "Melbourne, Australia",
  "United Arab Emirates": "United Arab Emirates",
};

export function regionNameFor(location) {
  if (!location) return "";
  return REGION_NAMES[location] || location.replace(/^(US|UK|DE|IT|ES)\s+/, "");
}

async function fetchNewsRss(query, limit = 8) {
  const url =
    "https://news.google.com/rss/search?q=" +
    encodeURIComponent(query) +
    "&hl=en-US&gl=US&ceid=US:en";
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (PIA Profile Manager)" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`News fetch failed (${res.status}) for "${query}"`);
  const xml = await res.text();
  return parseRssItems(xml).slice(0, limit);
}

export function parseRssItems(xml) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[1];
    const pick = (tag) => {
      const mm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
      return mm ? decodeXml(mm[1].replace(/<!\[CDATA\[|\]\]>/g, "")).trim() : "";
    };
    const title = pick("title");
    const link = pick("link");
    if (!title || !link) continue;
    // Google News titles end with " - Source".
    const sourceMatch = title.match(/^(.*)\s+-\s+([^-]+)$/);
    items.push({
      title: sourceMatch ? sourceMatch[1].trim() : title,
      source: pick("source") || (sourceMatch ? sourceMatch[2].trim() : ""),
      url: link,
      date: pick("pubDate"),
      summary: stripHtml(pick("description")).slice(0, 220),
    });
  }
  return items;
}

function decodeXml(s) {
  return s
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}
function stripHtml(s) {
  return decodeXml(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((i) => {
    const key = i.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const LOW_QUALITY = /you won't believe|shocking|click here|miracle cure|lottery|casino|betting odds/i;

export async function researchRegion(location, log = () => {}) {
  const region = regionNameFor(location);
  if (!region) return null;
  log(`Researching regional news for ${region}…`);

  const news = dedupe(
    (await fetchNewsRss(`${region} news today`, 10)).filter(
      (i) => !LOW_QUALITY.test(i.title)
    )
  );
  log(`Found ${news.length} regional news items.`);

  const foodQueries = [
    `best burger restaurants ${region}`,
    `pizza restaurants ${region}`,
    `restaurants near ${region}`,
    `local food businesses ${region}`,
    `popular dishes ${region} recipes`,
  ];
  const food = [];
  for (const q of foodQueries) {
    try {
      const items = await fetchNewsRss(q, 4);
      for (const item of items) food.push({ ...item, query: q });
    } catch (e) {
      log(`Food research note (${q}): ${e.message}`);
    }
  }
  const foodDeduped = dedupe(food).slice(0, 12);
  log(`Found ${foodDeduped.length} food/restaurant items.`);

  // News videos: legitimate public sources via YouTube search, opened
  // manually by the user in a separate tab (no artificial playback).
  const videos = [
    {
      title: `${region} local news today`,
      source: "YouTube search",
      url: "https://www.youtube.com/results?search_query=" +
        encodeURIComponent(`${region} local news today`),
    },
    {
      title: `${region} news live`,
      source: "YouTube search",
      url: "https://www.youtube.com/results?search_query=" +
        encodeURIComponent(`${region} news live`),
    },
  ];

  return {
    region,
    location,
    at: new Date().toISOString(),
    news,
    recommendations: news.slice(0, 3), // max 1–3/day, approval required
    food: foodDeduped,
    videos,
    ads: [], // ad discovery is reported from the Facebook step, never clicked
  };
}
