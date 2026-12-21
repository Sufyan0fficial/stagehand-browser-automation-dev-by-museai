// Facebook step (simplified per user): after VPN verification, simply
// open Facebook in the profile so the user can work manually. No
// notification checks, searches, or other automated activity.
export async function runFacebookWorkflow(
  browser,
  { pageUrl = "", log = () => {} } = {}
) {
  const page = await browser.context.newPage();
  log("Opening Facebook…");
  await page.goto("https://www.facebook.com/").catch((e) =>
    log(`Facebook navigation note: ${e.message}`)
  );
  await page.waitForTimeout(4000);

  const state = await page
    .evaluate(() => ({
      url: location.href,
      checkpoint:
        /checkpoint|two_step_verification/i.test(location.href),
      loginForm: !!document.querySelector(
        'input[name="email"], input[name="pass"], form[action*="login"]'
      ),
    }))
    .catch(() => ({ url: "", checkpoint: false, loginForm: false }));

  if (!/facebook\.com/i.test(state.url || "")) {
    log(`⚠ Facebook did not load (landed on ${state.url || "a blank/error page"}) — check that window manually.`);
    return { status: "not_loaded", url: state.url };
  }
  if (state.checkpoint) {
    log("⚠ Facebook is asking for verification — complete it manually in this window.");
    return { status: "verification_required", url: state.url };
  }
  if (state.loginForm) {
    log("⚠ Facebook shows a login form — log in manually in this window.");
    return { status: "not_logged_in", url: state.url };
  }

  if (pageUrl) {
    const target = /^https?:\/\//i.test(pageUrl) ? pageUrl : `https://${pageUrl}`;
    const pageTab = await browser.context.newPage();
    await pageTab.goto(target).catch((e) =>
      log(`Page navigation note: ${e.message}`)
    );
    log(`Facebook open, and your Page opened in a second tab: ${target}`);
  } else {
    log("Facebook open — over to you for manual work.");
  }
  return { status: "open", url: state.url };
}
