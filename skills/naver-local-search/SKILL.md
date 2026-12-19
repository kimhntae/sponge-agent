---
name: naver-local-search
description: Search places (restaurants, shops, landmarks) in Korea via the official Naver Search API (local). Use instead of scraping Naver Map, which blocks scripts with CAPTCHA. Requires NAVER_CLIENT_ID and NAVER_CLIENT_SECRET.
metadata: {"sponge": {"requires": {"bins": ["curl", "python3"], "env": ["NAVER_CLIENT_ID", "NAVER_CLIENT_SECRET"]}}}
---

# Naver Local Search Skill

Finds places through the Naver **Search API (local)**. The internal endpoints of the Naver Map website block script requests with CAPTCHA
(see the `web-access` skill), so do not scrape the map website — use this official API.

The `NAVER_CLIENT_ID` and `NAVER_CLIENT_SECRET` environment variables must hold the Client ID/Secret of an application
issued at the [Naver Developers Center](https://developers.naver.com) (API used: Search). The free quota is 25,000 calls per day.

## Search places

`<keyword>` is the search term. curl URL-encodes it. Write it in Korean, the way a local user would type it (for example,
an area name followed by a food type) — this API matches Korean queries best. `display` is 1–5.

```bash
curl -sG 'https://openapi.naver.com/v1/search/local.json' \
  --data-urlencode "query=<keyword>" -d "display=5" -d "sort=comment" \
  -H "X-Naver-Client-Id: $NAVER_CLIENT_ID" \
  -H "X-Naver-Client-Secret: $NAVER_CLIENT_SECRET" | \
python3 -c "
import sys, json, re
data = json.load(sys.stdin)
if 'errorCode' in data:
    print('API error:', data.get('errorCode'), data.get('errorMessage'))
    sys.exit(0)
for it in data.get('items', []):
    title = re.sub(r'<[^>]+>', '', it.get('title', ''))
    print(f\"{title} | {it.get('category','')} | {it.get('roadAddress') or it.get('address','')} | {it.get('telephone','')}\")
"
```

## Limits — tell the user

- The response contains only **name, category, address, and phone**. Opening hours, menus, reviews, and ratings are not in this API — say they are unavailable and do not make them up.
- If an `errorCode` comes back (`024` authentication failure, `SE99` system error, quota exceeded, etc.), report it as is. Do not burn the quota by retrying.
