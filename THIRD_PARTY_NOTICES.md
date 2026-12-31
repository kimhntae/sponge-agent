# Third-party notices

sponge is released under the MIT License (see `LICENSE`). This file lists the third-party work that sponge was written
with the help of, and reproduces the notice that work asks to be kept.

## OpenClaw

Parts of sponge were written while reading [OpenClaw](https://github.com/openclaw/openclaw), and some of that code was
adapted from it. Where code was adapted, sponge has since rewritten it in its own structure and names; what remains in
common is mostly API facts (endpoint addresses, field names), standard tables (reserved IP ranges, the Apple property-list
schema), plain behavior values (retry delays, default limits) and common idioms. This notice is kept because the
adapted code was seen and used before it was rewritten.

```
MIT License

Copyright (c) 2025 Peter Steinberger

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Where OpenClaw was consulted

The areas below were written after reading the corresponding OpenClaw code. Each has since been rewritten, replaced or
removed in sponge.

| Area in sponge | What was taken from OpenClaw's approach |
|---|---|
| Web page text extraction (`fetch-utils`) | HTML-to-text conversion steps and the limits that skip the DOM for very large or deep pages |
| Web tool helpers (`shared`) | Timeout and cache defaults, response body reading with a byte limit |
| `web_fetch` tool | Size and redirect limits, the order in which content types are handled |
| Redirect guard (`fetch-guard`) | Following redirects by hand with a visited set and its error messages |
| Search backends | Request and response shapes of the search APIs, freshness shortcuts and result limits (Perplexity and Grok backends have since been removed) |
| Session key normalization | The `agent:<id>:<rest>` key form, its normalization rules and kind checks |
| Presence registry | Time-limited registry of connected nodes (removed) |
| Cron next-run time | How the cron library is called and the rounding rules |
| Session store tests | Test cases for write serialization and path safety |
| Follow-up queue | Queue modes and overflow vocabulary |
| Bundled skill `weather` | Rewritten for sponge after reading OpenClaw's weather skill (`skills/weather/SKILL.md`, commit `126872115c1`) |

## Hermes Agent

Some bundled skills under `skills/` were rewritten for sponge after reading the corresponding skills in
[Hermes Agent](https://github.com/NousResearch/hermes-agent) (commit `a4994d4e`). Those skills are
`document-to-action-items` (from Hermes' `skills/productivity/document-to-action-items` and
`skills/productivity/meeting-action-items`) and `weekly-review-planning` (from `skills/productivity/weekly-review-planning`).
This notice is kept for those skills.

```
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dependencies

sponge installs its npm dependencies from the registry; each keeps its own license, and none of them is copyleft.

`clawpdf` (MIT, by the OpenClaw team) carries a WebAssembly build of [PDFium](https://pdfium.googlesource.com/pdfium/), the
PDF engine of Chromium: BSD-style terms of the PDFium Authors, with Apache License 2.0 parts. `read_file` opens PDF files with it.
