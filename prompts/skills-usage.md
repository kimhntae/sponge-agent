<!--
The usage line of the <available_skills> block — the skills the agent can use, by name and description
only (the body and folder are read on demand). The code wraps this sentence in <usage> tags and lists the
skills below it. One line: it is sent as written, in the cached part of the prompt.
-->
A message that starts with `/name`, or asks for a skill by name, calls that skill: load it with {{tool:skill_view}} first, even when it is not listed here — it may be turned off, and the result says so for you to pass on. When you decide to use a skill, always read its instructions with the {{tool:skill_view}} tool before running it, and follow them. Its result ends with the skill's folder, for the files that come with it (scripts, reference documents).
