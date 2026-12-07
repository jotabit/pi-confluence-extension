import assert from "node:assert/strict";
import test from "node:test";
import {
  detectMacros,
  extractHeadingOutline,
  extractSection,
  htmlToMarkdown,
  markdownToStorage,
} from "../src/converter.ts";

test("htmlToMarkdown converts Confluence Storage XHTML macros, task lists, links, and tables", () => {
  const storage = `
    <h1>Runbook</h1>
    <p>See <ac:link><ri:page ri:space-key="ENG" ri:content-title="Auth Guide" /><ac:plain-text-link-body><![CDATA[Auth Docs]]></ac:plain-text-link-body></ac:link> for <strong>details</strong>.</p>
    <ac:structured-macro ac:name="warning">
      <ac:parameter ac:name="title">Heads up</ac:parameter>
      <ac:rich-text-body><p>Restart <code>worker</code> carefully.</p></ac:rich-text-body>
    </ac:structured-macro>
    <ac:structured-macro ac:name="code">
      <ac:parameter ac:name="language">bash</ac:parameter>
      <ac:plain-text-body><![CDATA[kubectl get pods -n prod]]></ac:plain-text-body>
    </ac:structured-macro>
    <ac:task-list>
      <ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Check logs</ac:task-body></ac:task>
      <ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Notify team</ac:task-body></ac:task>
    </ac:task-list>
    <table>
      <thead><tr><th>Service</th><th>Port</th></tr></thead>
      <tbody><tr><td>api</td><td>8080</td></tr></tbody>
    </table>
  `;

  const md = htmlToMarkdown(storage);
  assert.ok(md.includes("# Runbook"));
  assert.ok(md.includes("[Auth Docs](confluence://ENG/Auth%20Guide)"));
  assert.ok(md.includes("**details**"));
  assert.ok(md.includes("> **Warning: Heads up**\n> Restart `worker` carefully."));
  assert.ok(md.includes("```bash\nkubectl get pods -n prod\n```"));
  assert.ok(md.includes("- [x] Check logs"));
  assert.ok(md.includes("- [ ] Notify team"));
  assert.ok(md.includes("| Service | Port |\n| --- | --- |\n| api | 8080 |"));
});

test("htmlToMarkdown handles rendered body.export_view HTML from dynamic macros", () => {
  const exportView = `
    <div class="confluence-information-macro confluence-information-macro-information">
      <p class="title">Included Summary</p>
      <div class="confluence-information-macro-body"><p>Live data &amp; status &mdash; OK</p></div>
    </div>
    <pre class="syntaxhighlighter-pre" data-syntaxhighlighter-params="brush: json; gutter: false">{"ok":true}</pre>
  `;
  const md = htmlToMarkdown(exportView);
  assert.ok(md.includes("> **Info: Included Summary**\n> Live data & status — OK"));
  assert.ok(md.includes("```json\n{\"ok\":true}\n```"));
});

test("markdownToStorage escapes XML/CDATA safely and produces valid Storage XHTML", () => {
  const md = [
    "## Setup & Config",
    "",
    "Run `echo a < b` and check [Guide](https://wiki.local/doc?a=1&b=2).",
    "",
    "```xml",
    "<root><![CDATA[nested]]></root>",
    "```",
    "",
    "> [!WARNING] Verify before applying",
    "",
    "- [x] Step one",
    "- [ ] Step two",
    "",
    "| Key | Value |",
    "| --- | --- |",
    "| env | prod |",
  ].join("\n");

  const storage = markdownToStorage(md);
  assert.ok(storage.includes("<h2>Setup &amp; Config</h2>"));
  assert.ok(storage.includes("<code>echo a &lt; b</code>"));
  assert.ok(storage.includes('<a href="https://wiki.local/doc?a=1&amp;b=2">Guide</a>'));
  assert.ok(storage.includes("]]]]><![CDATA[>"));
  assert.ok(storage.includes('<ac:structured-macro ac:name="warning">'));
  assert.ok(storage.includes("<ac:task-status>complete</ac:task-status>"));
  assert.ok(storage.includes("<table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>env</td><td>prod</td></tr></tbody></table>"));
});

test("detectMacros, extractHeadingOutline, and extractSection work as expected", () => {
  const storage = `<p>Hi</p><ac:structured-macro ac:name="detailssummary"></ac:structured-macro><ac:layout></ac:layout>`;
  const info = detectMacros(storage);
  assert.deepEqual(info.macroNames, ["detailssummary"]);
  assert.equal(info.hasLayouts, true);
  assert.equal(info.hasProtectedContent, true);
  assert.equal(info.hasDynamicTransclusion, true);

  const md = [
    "# Intro",
    "Top text",
    "## Troubleshooting",
    "Check metrics",
    "### Logs",
    "Look at stderr",
    "## Appendix",
    "Links",
  ].join("\n");

  const headings = extractHeadingOutline(md);
  assert.equal(headings.length, 4);

  const section = extractSection(md, "troubleshooting");
  assert.equal(section.found, true);
  assert.equal(section.heading, "## Troubleshooting");
  assert.ok(section.content?.includes("### Logs"));
  assert.ok(!section.content?.includes("## Appendix"));

  const missing = extractSection(md, "nonexistent");
  assert.equal(missing.found, false);
  assert.equal(missing.availableHeadings.length, 4);
});
