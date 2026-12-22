<!--
The request sponge sends when a conversation is compacted: the conversation goes along as the
transcript, and this text asks for a summary that replaces it. An empty or failed answer falls back to
pruning (src/app/compaction/llm-strategy.ts).

- This comment is not sent.
- Placeholders: outputLanguage, exactly once below.
- Written in English for every user; the language of the summary is named by the outputLanguage line: the user's own note in the profile
  ("Language and tone" in USER.md), or the display language setting when that note is empty.
  A session that may not read the profile (a scheduled run, spec PM-25) always gets the display language.
- Item 2 says what to write when nothing is open (T-1938). This request is the last user message of the conversation,
  so with nothing else to report the model wrote "summarizing the conversation" as the current work, and the next
  turn could take that for the job. Measured: cc-haiku 22/108, cc-sonnet 7/90, API sonnet 8/72 before; 0 of 270
  with this wording. Wordings that point at the request ("before this message", "not counting this request") still
  brought it up.
- Item 3 and the "Take everything" line keep the summary to what the conversation says (T-1924). They do not stop
  the claudecode CLI's environment block on their own: that block names the empty one-shot folder and whether it
  is a repository, and under the CLI's default agent prompt a summary of a conversation about a script still
  listed that folder as the working directory in 8 of 8 cc-haiku runs (T-1928). What stops it is the claudecode
  executor's own system prompt for one-shot calls (src/adapters/providers/claudecode/executor.ts); the two lines
  stay because they say what a summary of any provider should hold.
-->

Summarize the conversation so far in compact form. The summary is used as the context for continuing the conversation.
Cover these points concisely:
1. What we did so far
2. What we are doing now; if nothing is open, the last topic we covered
3. The files and locations the conversation names
4. What comes next
Keep key decisions and code locations; leave out greetings and small talk.
Take everything from the conversation itself, not from your own working directory or environment.
Write the summary in {{outputLanguage}}, whatever language the conversation uses.
