// Facebook in-session workflow (user-authorized, own accounts/pages).
// Runs only after VPN verification, in the existing automation browser.
// Read-only inspection: notifications, Facebook search for regional news,
// recent public posts, and genuinely-visible sponsored ads (reported,
// never clicked). No likes/comments/shares/follows, no ad engagement,
// no checkpoint bypass — verification screens pause for the user.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Honest-completion guards. A step counts as done only when the page
// demonstrably loaded in a logged-in Facebook session — never merely
// because navigation/evaluation failed silently (blank page, network
// error, logged-out landing). Exported for unit tests.
export function isVerifiedAccount(state) {
  return !!(
    state?.onFacebook &&
    state?.hasLoggedInChrome &&
    !state?.checkpoint &&
    !state?.loginForm
  );
}

export function stepPageLoaded(state, pathPart) {
  return !!(
    isVerifiedAccount(state) &&
    (state.url || "").includes(pathPart) &&
    (state.bodyLength || 0) > 200
  );
}

export async function runFacebookWorkflow(
  browser,
  { pageUrl = "", region = "", log = () => {} } = {}
) {
  const execution = {
    accountVerified: false,
    notificationsReviewed: false,
    notifications: [],
    newsSearchCompleted: false,
    recentPostsReviewed: 0,
    recentPosts: [],
    recommendationsGenerated: 0,
    recommendations: [],
    adsDetected: [],
    adsChecked: false,
    newsVideoOpened: false,
    errors: [],
  };

  const page = await browser.context.newPage();
  log("Opening Facebook…");
  await page.goto("https://www.facebook.com/").catch((e) =>
    log(`Facebook navigation note: ${e.message}`)
  );
  await page.waitForTimeout(4000);

  const state = await probeFacebook(page);
  if (state.checkpoint) {
    log("⚠ Facebook verification/checkpoint. Pausing — complete it manually, then click Start again.");
    execution.errors.push("verification_required");
    return { status: "verification_required", execution, url: state.url };
  }
  if (state.loginForm) {
    log("⚠ Facebook not logged in in this profile. Log in manually once; session persists.");
    execution.errors.push("not_logged_in");
    return { status: "not_logged_in", execution, url: state.url };
  }
  if (!isVerifiedAccount(state)) {
    // Blank/error/consent page or a logged-out landing without a form:
    // absence of a login form is NOT proof of a logged-in account.
    log("⚠ Facebook page did not show a logged-in session (no profile/notifications/search chrome). Not reporting the account as verified — check the tab manually, then click Start again.");
    execution.errors.push("account_not_verified: logged-in session not confirmed");
    return { status: "account_not_verified", execution, url: state.url };
  }
  execution.accountVerified = true;
  log(`Facebook logged in${state.accountName ? ` as "${state.accountName}"` : ""}.`);
  if (state.notifications !== null && state.notifications !== undefined) {
    log(`Notifications badge: ${state.notifications} unread.`);
  }
  if (state.restriction) {
    log("⚠ Account appears restricted/limited. Reporting only; no workaround attempted.");
  }

  // --- Notifications: open and inspect recent items (read-only) ---
  try {
    log("Opening Notifications…");
    await page.goto("https://www.facebook.com/notifications");
    await page.waitForTimeout(4000);
    const notifState = await probeFacebook(page);
    if (notifState.checkpoint) throw new Error("verification_required on notifications");
    if (!stepPageLoaded(notifState, "/notifications"))
      throw new Error("notifications page did not load in a logged-in session");
    execution.notifications = await page.evaluate(() => {
      const items = [];
      const links = [...document.querySelectorAll('a[href]')];
      for (const a of links) {
        const text = (a.innerText || "").replace(/\s+/g, " ").trim();
        if (text.length < 25 || text.length > 300) continue;
        if (/^(home|watch|marketplace|groups|gaming|menu|notifications)$/i.test(text)) continue;
        if (items.some((i) => i.text === text)) continue;
        items.push({ text, url: a.href });
        if (items.length >= 10) break;
      }
      return items;
    });
    execution.notificationsReviewed = true;
    log(`Notifications reviewed: ${execution.notifications.length} recent items read.`);
    execution.notifications.slice(0, 5).forEach((n) => log(`  • ${n.text.slice(0, 120)}`));
  } catch (e) {
    execution.errors.push(`notifications: ${e.message}`);
    log(`Notifications step blocked: ${e.message}`);
  }

  // --- Page access ---
  let pageAccess = null;
  if (pageUrl) {
    log(`Opening your Page: ${pageUrl}`);
    await page.goto(pageUrl).catch((e) => log(`Page navigation note: ${e.message}`));
    await page.waitForTimeout(4000);
    const pageState = await probeFacebook(page);
    if (pageState.checkpoint) {
      execution.errors.push("verification_required on Page");
      log("⚠ Verification required on the Page. Pausing for manual completion.");
    } else {
      pageAccess = {
        title: pageState.title,
        canManage: pageState.canManage,
        url: pageState.url,
      };
      log(`Page open: "${pageState.title || pageUrl}"${pageState.canManage ? " — management access detected." : "."}`);
    }
  }

  // --- Facebook search for regional news + recent public posts ---
  if (region) {
    try {
      const query = `${region} news`;
      log(`Searching Facebook for "${query}" (recent posts)…`);
      const searchUrl =
        "https://www.facebook.com/search/posts/?q=" + encodeURIComponent(query);
      await page.goto(searchUrl);
      await page.waitForTimeout(5000);
      const searchState = await probeFacebook(page);
      if (searchState.checkpoint) throw new Error("verification_required on search");
      if (searchState.loginForm) throw new Error("logged out during search");
      if (!stepPageLoaded(searchState, "/search/"))
        throw new Error("Facebook search page did not load in a logged-in session");

      // Scroll a little to load more results (reading only).
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => window.scrollBy(0, 900)).catch(() => {});
        await sleep(1500);
      }

      execution.recentPosts = await page.evaluate(() => {
        const posts = [];
        const candidates = [
          ...document.querySelectorAll('[role="article"], div[data-ad-preview="message"]'),
        ];
        for (const el of candidates) {
          const text = (el.innerText || "").replace(/\s+/g, " ").trim();
          if (text.length < 60) continue;
          const link =
            el.querySelector('a[href*="/posts/"], a[href*="story_fbid"], a[href*="/permalink/"]')?.href ||
            el.querySelector("a[href]")?.href ||
            "";
          const title = text.slice(0, 140);
          if (posts.some((p) => p.title === title)) continue;
          posts.push({ title, summary: text.slice(0, 300), url: link, source: "Facebook post" });
          if (posts.length >= 12) break;
        }
        return posts;
      });
      if (!execution.recentPosts.length && !searchState.noResults) {
        // Search page loaded but nothing parsed and Facebook did not say
        // "no results" — that is a parsing/blocking failure, not success.
        throw new Error("search loaded but no posts could be read (layout change or block)");
      }
      execution.newsSearchCompleted = true;
      execution.recentPostsReviewed = execution.recentPosts.length;
      // Real recommendation objects (max 3), not just a count.
      execution.recommendations = execution.recentPosts.slice(0, 3);
      execution.recommendationsGenerated = execution.recommendations.length;
      log(
        `Facebook news search completed: ${execution.recentPostsReviewed} recent public posts reviewed, ` +
          `${execution.recommendationsGenerated} sharing recommendation(s) prepared for your approval.`
      );
      execution.recentPosts.slice(0, 5).forEach((p) => log(`  • ${p.title.slice(0, 120)}`));
    } catch (e) {
      execution.errors.push(`facebook_search: ${e.message}`);
      log(`Facebook search step blocked: ${e.message}`);
    }

    // --- Ad detection in the actual Facebook session (read-only) ---
    try {
      log("Checking Facebook feed for genuinely visible sponsored ads (read-only, no clicks)…");
      await page.goto("https://www.facebook.com/");
      await page.waitForTimeout(5000);
      const feedState = await probeFacebook(page);
      if (!isVerifiedAccount(feedState) || (feedState.bodyLength || 0) <= 200)
        throw new Error("Facebook feed did not load in a logged-in session");
      for (let i = 0; i < 4; i++) {
        await page.evaluate(() => window.scrollBy(0, 1000)).catch(() => {});
        await sleep(1500);
      }
      execution.adsDetected = await page.evaluate(() => {
        const ads = [];
        const all = [...document.querySelectorAll("span, div, a")];
        for (const el of all) {
          if ((el.textContent || "").trim() !== "Sponsored") continue;
          // Walk up to the post container and read its visible text.
          let node = el;
          for (let i = 0; i < 8 && node; i++) node = node.parentElement;
          const text = (node?.innerText || "").replace(/\s+/g, " ").trim();
          if (!text) continue;
          const snippet = text.slice(0, 220);
          if (ads.some((a) => a.snippet === snippet)) continue;
          ads.push({ snippet });
          if (ads.length >= 10) break;
        }
        return ads;
      });
      execution.adsChecked = true;
      log(
        execution.adsDetected.length
          ? `Ads detected in session: ${execution.adsDetected.length} sponsored item(s) observed (not clicked).`
          : "Ads checked: no sponsored items observed in the feed during this run."
      );
      execution.adsDetected.slice(0, 5).forEach((a) => log(`  • Ad: ${a.snippet.slice(0, 140)}`));
    } catch (e) {
      execution.errors.push(`ad_detection: ${e.message}`);
      log(`Ad detection step blocked: ${e.message}`);
    }

    // --- Regional news video in a separate tab for manual watching ---
    try {
      const videoUrl =
        "https://www.youtube.com/results?search_query=" +
        encodeURIComponent(`${region} local news today`);
      const videoPage = await browser.context.newPage();
      await videoPage.goto(videoUrl);
      const landed = await videoPage
        .evaluate(() => location.href)
        .catch(() => "");
      if (!landed.includes("youtube.com"))
        throw new Error(`news video tab did not reach YouTube (${landed || "blank"})`);
      execution.newsVideoOpened = true;
      execution.newsVideoUrl = videoUrl;
      log(`Regional news video search opened in a separate tab (${region}) for manual watching.`);
    } catch (e) {
      execution.errors.push(`news_video: ${e.message}`);
      log(`News video step blocked: ${e.message}`);
    }
  }

  return {
    status: pageAccess ? "page_open" : "logged_in",
    accountName: state.accountName,
    notifications: state.notifications,
    restriction: !!state.restriction,
    pageTitle: pageAccess?.title,
    canManage: pageAccess?.canManage,
    url: state.url,
    execution,
  };
}

async function probeFacebook(page) {
  return page
    .evaluate(() => {
      const url = location.href;
      const text = document.body?.innerText || "";
      const checkpoint =
        /checkpoint|two_step_verification|confirm your identity/i.test(url) ||
        /confirm your identity|we need to confirm|unusual activity/i.test(text);
      const loginForm = !!document.querySelector(
        'input[name="email"], input[name="pass"], form[action*="login"]'
      );
      let accountName = null;
      const profileEl = document.querySelector(
        '[aria-label^="Your profile"], a[href*="/me/"], [data-testid="profile_icon"]'
      );
      const label = profileEl?.getAttribute("aria-label") || "";
      const m = label.match(/your profile,?\s*(.+)/i);
      if (m) accountName = m[1].trim();
      const restriction =
        /your account has been restricted|account restricted|temporarily blocked|you can't post|feature limited/i.test(text);
      let notifications = null;
      const notifEl = document.querySelector('[aria-label^="Notifications"]');
      const notifLabel = notifEl?.getAttribute("aria-label") || "";
      const nm = notifLabel.match(/(\d+)\s*(unread|new)/i);
      if (nm) notifications = parseInt(nm[1], 10);
      else if (notifEl) notifications = 0;
      const canManage =
        /professional dashboard|manage page|edit page|page settings|meta business/i.test(text);
      const onFacebook = /(^|\.)facebook\.com$/i.test(location.hostname);
      const hasLoggedInChrome = !!document.querySelector(
        '[aria-label^="Notifications"], [aria-label^="Your profile"], [aria-label="Search Facebook"], input[placeholder^="Search Facebook"], [aria-label="Home"]'
      );
      const noResults =
        /no results|we didn't find|no posts|nothing found/i.test(text);
      return {
        url, title: document.title, checkpoint, loginForm, accountName,
        canManage, restriction, notifications, onFacebook,
        hasLoggedInChrome, bodyLength: text.length, noResults,
      };
    })
    .catch(() => ({
      url: "", title: "", checkpoint: false, loginForm: false,
      onFacebook: false, hasLoggedInChrome: false, bodyLength: 0,
    }));
}
