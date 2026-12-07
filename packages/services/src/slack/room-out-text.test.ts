import { expect, test } from "bun:test";
import {
  cutForSlack,
  OUTBOUND_TEXT_MAX,
  speakerLine,
  toSlackMrkdwn,
} from "./room-out-text.ts";

test("short text passes through", () => {
  expect(cutForSlack("hello")).toBe("hello");
});

test("long text is cut to the limit with an ellipsis", () => {
  const cut = cutForSlack("a".repeat(OUTBOUND_TEXT_MAX + 50));
  expect(cut.length).toBe(OUTBOUND_TEXT_MAX);
  expect(cut.endsWith("…")).toBe(true);
});

test("a cut never splits a surrogate pair", () => {
  const cut = cutForSlack("😀".repeat(OUTBOUND_TEXT_MAX));
  expect(cut.length).toBeLessThanOrEqual(OUTBOUND_TEXT_MAX);
  expect(cut.replaceAll("😀", "").replaceAll("…", "")).toBe("");
});

test("the speaker line puts the name in bold before the text", () => {
  expect(speakerLine("Ada Lovelace", "hi there")).toBe(
    "*Ada Lovelace:* hi there"
  );
});

test("the name loses markup and line breaks", () => {
  expect(speakerLine("*Ada*\n_L_", "hi")).toBe("*Ada L:* hi");
});

test("a missing or empty name falls back to Someone", () => {
  expect(speakerLine(null, "hi")).toBe("*Someone:* hi");
  expect(speakerLine("  ", "hi")).toBe("*Someone:* hi");
});

test("a long name is cut and the whole line stays within the limit", () => {
  const line = speakerLine("n".repeat(500), "x".repeat(OUTBOUND_TEXT_MAX));
  expect(line.length).toBeLessThanOrEqual(OUTBOUND_TEXT_MAX);
  expect(line.startsWith(`*${"n".repeat(80)}:* `)).toBe(true);
});

test("toSlackMrkdwn turns markdown into mrkdwn", () => {
  expect(toSlackMrkdwn("**bold** and *it* and ~~gone~~")).toBe(
    "*bold* and _it_ and ~gone~"
  );
  expect(toSlackMrkdwn("# Title\n- one\n* two")).toBe("*Title*\n• one\n• two");
  expect(toSlackMrkdwn("[docs](https://x.io/a?b=1&c=2)")).toBe(
    "<https://x.io/a?b=1&amp;c=2|docs>"
  );
});

test("toSlackMrkdwn escapes angle brackets and ampersands, keeping quotes", () => {
  expect(toSlackMrkdwn("a < b & c\n> quoted")).toBe(
    "a &lt; b &amp; c\n> quoted"
  );
});

test("toSlackMrkdwn leaves code spans as written apart from escaping", () => {
  expect(toSlackMrkdwn("`**x** <y>` and **z**")).toBe(
    "`**x** &lt;y&gt;` and *z*"
  );
  expect(toSlackMrkdwn("```\n**x**\n```")).toBe("```\n**x**\n```");
});

test("speakerLine escapes control syntax in the name, and a cut never leaves a token open", () => {
  expect(speakerLine("<!channel>", "hi")).toBe("*&lt;!channel&gt;:* hi");
  const cut = cutForSlack(
    `${"a".repeat(OUTBOUND_TEXT_MAX - 5)} <https://x.io|label>`
  );
  expect(cut.endsWith("…")).toBe(true);
  expect(cut.includes("<")).toBe(false);
});

test("toSlackMrkdwn keeps numbered and nested lists", () => {
  expect(
    toSlackMrkdwn("1. one\n2. **two**\n- a\n  - nested\n    * deeper")
  ).toBe("1. one\n2. *two*\n• a\n  • nested\n    • deeper");
});

test("toSlackMrkdwn turns bold italics into bold around italics", () => {
  expect(toSlackMrkdwn("***both*** and **bold _it_**")).toBe(
    "*_both_* and *bold _it_*"
  );
});

test("toSlackMrkdwn drops bold markers inside a heading", () => {
  expect(toSlackMrkdwn("### Speakers for **Sydney** ##")).toBe(
    "*Speakers for Sydney*"
  );
});

test("toSlackMrkdwn keeps parentheses in a link URL and turns an image into a link", () => {
  expect(
    toSlackMrkdwn("[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) here")
  ).toBe("<https://en.wikipedia.org/wiki/Foo_(bar)|Foo> here");
  expect(toSlackMrkdwn("![logo](https://x.io/a.png)")).toBe(
    "<https://x.io/a.png|logo>"
  );
});

test("toSlackMrkdwn leaves a link URL alone after converting it", () => {
  expect(toSlackMrkdwn("[init](https://x.io/__init__.py)")).toBe(
    "<https://x.io/__init__.py|init>"
  );
});

test("toSlackMrkdwn converts a link label and restores escapes inside it", () => {
  expect(toSlackMrkdwn("[**Foo**](https://x.io)")).toBe("<https://x.io|*Foo*>");
  expect(toSlackMrkdwn("[a\\_b](https://x.io/\\_c)")).toBe(
    "<https://x.io/_c|a_b>"
  );
});

test("toSlackMrkdwn keeps an autolink as a link", () => {
  expect(toSlackMrkdwn("see <https://x.io/a?b=1&c=2>")).toBe(
    "see <https://x.io/a?b=1&amp;c=2>"
  );
});

test("toSlackMrkdwn renders a table as aligned columns in a code block", () => {
  expect(
    toSlackMrkdwn(
      "Speakers:\n\n| Name | Time |\n|:---|---:|\n| **Daniela** | 6:25pm |\n| Mack & co | `6:45` |\n\nDone."
    )
  ).toBe(
    "Speakers:\n\n```\nName       Time\n---------  ------\nDaniela    6:25pm\nMack &amp; co  6:45\n```\n\nDone."
  );
});

test("toSlackMrkdwn drops the language tag of a fenced block", () => {
  expect(toSlackMrkdwn("```ts\nconst a = 1 < 2;\n```")).toBe(
    "```\nconst a = 1 &lt; 2;\n```"
  );
});

test("toSlackMrkdwn drops horizontal rules, flattens nested quotes and shows task boxes", () => {
  expect(
    toSlackMrkdwn("a\n---\nb\n* * *\n>> deep\n- [ ] todo\n- [x] done")
  ).toBe("a\n\nb\n\n> deep\n• ☐ todo\n• ☑ done");
});

test("toSlackMrkdwn leaves a backslash-escaped character as written, without the backslash", () => {
  expect(toSlackMrkdwn("2\\*3\\*4 and \\_x\\_")).toBe("2*3*4 and _x_");
});

test("toSlackMrkdwn still escapes Slack control syntax", () => {
  expect(toSlackMrkdwn("<!channel> [x](https://a.io|<!here>)")).toBe(
    "&lt;!channel&gt; [x](https://a.io|&lt;!here&gt;)"
  );
});
