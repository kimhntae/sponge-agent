---
name: web-access
description: Use before fetching a website or its data (maps, shopping, portals, listings). Go up the steps in order — {{tool:web_search}} to find out how, {{tool:web_fetch}} to read the page, then an official API or public data, then {{tool:browser_open}} in an anonymous window (the user approves each site), and a logged-in window only for the user's own account pages. A page a script draws (a map, for example) may be opened with {{tool:browser_open}} right away. If a site stopped you or another source stood in, say so in the answer. Never fake request values (headers, User-Agent), solve a CAPTCHA, borrow a login, repeat a blocked request, or call a site's internal API directly.
---

# Web Access — climb the steps, stay behind the lines

A site that blocks scripts does not open up because the script is written better. Go up the steps below one at a time. A page a script draws (a map, for example) may be opened at step 4 right away; going through the earlier steps first is fine too.

## Steps

1. **Search** — {{tool:web_search}} to find where the information lives and what official way exists. Move on once you know where it is.
2. **Fetch the page** — {{tool:web_fetch}} on the page you found. Move on if the page has no content. If the site blocks the request, go straight to step 4 and open the page there once.
3. **Official API or public data** — use the site's official API or an open-data source, and an official-API skill if one is active (e.g. `naver-local-search` for places). Move on if the site has none or the key is missing.
4. **Browser** — {{tool:browser_open}} opens the page in this project's own anonymous browser window, the way a person would. The user is asked for each new site and may say no; then stop and report. Read with {{tool:browser_read}}, act with the numbered elements it lists, and close with {{tool:browser_close}} when done. Do not start a browser with `{{tool:bash}}` yourself.
5. **Logged-in window** — only when the answer is on the user's own account pages (their orders, their posts) and the user asked for it: {{tool:browser_open}} with `window: "logged-in"` opens the project's browser where the user logged in by hand. The user is asked for each site in this window separately. Reading is fine; pressing a button, submitting a form or typing is asked every time, and a no means it did not happen. Read the page's text there — {{tool:browser_responses}} gives nothing in this window, because a response can carry the user's login token. If the page shows you are not logged in, ask the user to run `/browser login <address>` and log in themselves — never log in or type a password yourself.

The first three steps are allowed without asking; step 4 asks the user once per site. Step 5 asks once per site too, and again before every button, submit or typing.

If the user told you exactly how to do it, do it that way inside the lines below.

## Two different things — do not mix them

- **Blocked**: a `captcha`/`ncaptcha`/`recaptcha`/`challenge`/`Access Denied`/`Just a moment` marker, or HTTP `403`/`429`. The site refused this request.
- **Needs a browser**: HTTP `200` but the body is only a shell (a few words, no data) because a script draws the page. Nothing refused you — a plain fetch just cannot see it.

## Never, at any step

- **Fake values**: do not change or invent request headers, the User-Agent or a browser fingerprint.
- **Solve a CAPTCHA**: in a chat, hand it to the user; in a scheduled run, report the run as failed.
- **Borrow a login**: do not take cookies or sessions from the user's own browser.
- **Repeat a blocked request**: after a `403`/`429` do not send that request again. Open the page in the browser once (step 4). If that is blocked too or shows a CAPTCHA, stop and report.
- **Call internal APIs**: do not call a site's internal endpoints yourself — that includes taking the address of a response the page loaded ({{tool:browser_responses}}) and calling it with another page number. Only the official API (step 3) is allowed; to see more, use the page itself (scroll, its next button).

## What to say in the answer

- If a site stopped you or you used another source instead: which site and by which signal, which step you reached, and what worked. If the browser opened the page right away, naming the source is enough.
- If you used search results instead of the site, say so, and do not present snippets as the site's data.
- A blocked or empty result is not proof that nothing exists — say it could not be read. A search with no results is not a block: reword the query instead of going up to the browser.
