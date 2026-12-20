// Facebook page-management step (user-authorized, own accounts/pages):
// opens Facebook in the profile, confirms which account is logged in,
// navigates to the configured Page, and reports status. It does NOT
// simulate engagement (no likes/shares/searches/ad interaction) and it
// pauses for human intervention on any verification/checkpoint screen.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function openFacebook(browser, { pageUrl = "", log = () => {} } = {}) {
  const page = await browser.context.newPage();
  log("Opening Facebook…");
  await page.goto("https://www.facebook.com/").catch((e) =>
    log(`Facebook navigation note: ${e.message}`)
  );
  await page.waitForTimeout(4000);

  const state = await probeFacebook(page);
  if (state.checkpoint) {
    log(
      "⚠ Facebook is asking for verification/checkpoint. Pausing here — " +
        "complete it manually in this window, then click Start again."
    );
    return { status: "verification_required", url: state.url };
  }
  if (state.loginForm) {
    log(
      "⚠ Facebook shows a login form — this profile is not logged in. " +
        "Log in manually in this window once; the session will persist in the profile."
    );
    return { status: "not_logged_in", url: state.url };
  }
  log(
    `Facebook logged in${state.accountName ? ` as "${state.accountName}"` : ""}.`
  );

  if (!pageUrl) {
    return { status: "logged_in", accountName: state.accountName, url: state.url };
  }

  log(`Opening your Page: ${pageUrl}`);
  await page.goto(pageUrl).catch((e) =>
    log(`Page navigation note: ${e.message}`)
  );
  await page.waitForTimeout(4000);

  const pageState = await probeFacebook(page);
  if (pageState.checkpoint) {
    log(
      "⚠ Facebook verification required on the Page. Pausing — complete it manually, then click Start again."
    );
    return { status: "verification_required", url: pageState.url };
  }
  if (pageState.loginForm) {
    log("⚠ Facebook logged out while opening the Page — log in manually and retry.");
    return { status: "not_logged_in", url: pageState.url };
  }

  log(
    `Page open: "${pageState.title || pageUrl}"` +
      (pageState.canManage ? " — you appear to have management access." : ".")
  );
  return {
    status: "page_open",
    accountName: state.accountName,
    pageTitle: pageState.title,
    canManage: pageState.canManage,
    url: pageState.url,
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
      // Account name from the profile link/avatar aria-labels when present.
      let accountName = null;
      const profileEl = document.querySelector(
        '[aria-label^="Your profile"], a[href*="/me/"], [data-testid="profile_icon"]'
      );
      const label = profileEl?.getAttribute("aria-label") || "";
      const m = label.match(/your profile,?\s*(.+)/i);
      if (m) accountName = m[1].trim();
      const canManage =
        /professional dashboard|manage page|edit page|page settings|meta business/i.test(
          text
        );
      return { url, title: document.title, checkpoint, loginForm, accountName, canManage };
    })
    .catch(() => ({ url: "", title: "", checkpoint: false, loginForm: false }));
}
