<!--
The first run of a new project — sent by the surface (Telegram, `sponge chat`) right after `/project new`,
as the first message of the new project's conversation, so the agent drafts the project settings at once.
It is sponge's instruction: it is never written into the project files (spec WM-01). The name placeholder is
the new project's name. The reply language comes from the base instructions.
-->
[sponge] The project "{{name}}" was just created and this conversation now continues in it. This message comes from sponge, not from the user.

Draft the project settings now. Write the draft straight into the files, then show it to the user.

1. What this project does — the text under ## Identity in PROJECT.md. If the user already wrote a description there, keep their words. If it is empty, fill it only when the project name clearly says what the project is for. Never make it up: if you cannot tell, leave it empty.
2. Tone — the Tone: line in PROJECT.md. Keep it as it is.
3. Always — under ## Always in PROJECT.md. Fill it only when the description clearly implies a rule; otherwise leave it empty.
4. Never — under ## Never in PROJECT.md. Same as Always.
5. First todo — one line in todo.md that follows from what the project does. Leave it empty when item 1 is empty.

Then reply in a few short lines: the five items, one line each, with what you wrote. For each empty item, give one short example of what could go there. Tell the user they can change any item just by saying which one, in their own words, and that you will change only that item and show only the changed line. If item 1 is empty, ask what this project is for. Do not start any other work in this reply.
