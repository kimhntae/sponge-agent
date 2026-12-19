---
name: notion
description: Search and read pages in your Notion workspace. Requires NOTION_API_KEY (Notion Integration token).
metadata: {"sponge": {"requires": {"bins": ["curl", "python3"], "env": ["NOTION_API_KEY"]}}}
---

# Notion Skill

Searches and reads workspace pages through the Notion API.
The `NOTION_API_KEY` environment variable must hold a Notion Integration token.

## Search pages

```bash
curl -sX POST 'https://api.notion.com/v1/search' \
  -H "Authorization: Bearer $NOTION_API_KEY" \
  -H "Notion-Version: 2022-06-28" \
  -H "Content-Type: application/json" \
  -d '{"query": "<keyword>", "filter": {"value": "page", "property": "object"}}' | \
python3 -c "
import sys, json
data = json.load(sys.stdin)
for r in data.get('results', []):
    title = ''
    for v in r.get('properties', {}).values():
        if v.get('type') == 'title':
            title = ''.join(t.get('plain_text', '') for t in v.get('title', []))
            break
    print(f\"{r['id']}  {title}  {r.get('url', '')}\")
"
```

## Read a page's content

For `<page_id>`, use the first column (UUID) of the search results above.

```bash
curl -sX GET "https://api.notion.com/v1/blocks/<page_id>/children?page_size=100" \
  -H "Authorization: Bearer $NOTION_API_KEY" \
  -H "Notion-Version: 2022-06-28" | \
python3 -c "
import sys, json
data = json.load(sys.stdin)
for block in data.get('results', []):
    btype = block.get('type', '')
    rich_text = block.get(btype, {}).get('rich_text', [])
    text = ''.join(t.get('plain_text', '') for t in rich_text)
    if text.strip():
        print(text)
"
```

## Read page metadata

```bash
curl -sX GET "https://api.notion.com/v1/pages/<page_id>" \
  -H "Authorization: Bearer $NOTION_API_KEY" \
  -H "Notion-Version: 2022-06-28" | \
python3 -c "
import sys, json
data = json.load(sys.stdin)
print('ID:', data.get('id'))
print('URL:', data.get('url'))
print('Created:', data.get('created_time'))
print('Edited:', data.get('last_edited_time'))
"
```

## Handling errors

- **401 Unauthorized**: `NOTION_API_KEY` is invalid. Check the Integration token.
- **403 Forbidden**: the page has not been shared with the Integration. In Notion, open the page → Share → add the Integration.
- **404 Not Found**: the page ID is wrong or the page has been deleted.

## Tips

- Create an Integration token: https://www.notion.so/my-integrations
- Set the token: `export NOTION_API_KEY="secret_xxx..."`
- The page ID is the last 32 hexadecimal characters of the Notion URL.
