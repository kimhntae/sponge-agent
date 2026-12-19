<!--
The <project_health> signal — added at the end of an owner session's prompt when the load-time checks
found something to tidy. The items placeholder is the list of findings, joined with "; ". The code wraps this text in
<project_health> tags. One line: the whole signal is sent as a single line.
-->
If tidying looks needed, suggest it to the user naturally: {{items}}. {{shared:reportAsIs}}
