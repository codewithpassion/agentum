/** Most characters of one room post that go to Slack. Slack advises staying under 4,000. */
export const OUTBOUND_TEXT_MAX = 3900;

const FALLBACK_NAME = "Someone";
const NAME_MAX = 80;
const ELLIPSIS = "…";

/** Escapes the three characters Slack reads as control syntax. */
const escapeSlack = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const WHITESPACE_RUN = /\s+/g;
/** A `<...` or `&...` the cut left open, which Slack would read as broken markup. */
const OPEN_TOKEN = /<[^>]*$|&[a-z]*$/;
const NAME_MARKUP = /[*_~`]/g;

/** The longest prefix of `text` that holds at most `maxLength` UTF-16 units, without splitting a character. */
const cutToLength = (text: string, maxLength: number): string => {
  let cut = "";
  for (const character of text) {
    if (cut.length + character.length > maxLength) {
      break;
    }
    cut += character;
  }
  return cut;
};

/** The text cut to what one Slack message takes, with an ellipsis when it was cut. */
export const cutForSlack = (text: string): string => {
  if (text.length <= OUTBOUND_TEXT_MAX) {
    return text;
  }
  const cut = cutToLength(text, OUTBOUND_TEXT_MAX - ELLIPSIS.length).replace(
    OPEN_TOKEN,
    ""
  );
  return `${cut.trimEnd()}${ELLIPSIS}`;
};

/**
 * The line a room post goes out as when the Slack app that sends it is not the
 * author's own: the author's name in bold, then the text. The name loses line
 * breaks and Slack markup characters, so it cannot change the look of the text.
 */
export const speakerLine = (
  name: string | null | undefined,
  text: string
): string => {
  const label =
    cutToLength(
      (name ?? "").replace(NAME_MARKUP, "").replace(WHITESPACE_RUN, " ").trim(),
      NAME_MAX
    ).trimEnd() || FALLBACK_NAME;
  return cutForSlack(`*${escapeSlack(label)}:* ${text}`);
};

const FENCE = /(```[\s\S]*?```)/;
const FENCE_LANGUAGE = /^```[\w#+.-]+[ \t]*\n/;
const CODE_SPAN = /(`[^`\n]+`)/;
const ESCAPED = /\\([\\`*_{}[\]()#+\-.!~|])/g;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm;
const TASK = /^([ \t]*)[-*+] +\[([ xX])\] +/gm;
const BULLET = /^([ \t]*)[-*+] +/gm;
const HEADING = /^#{1,6} +(.+?) *#*$/gm;
const QUOTE = /^&gt;(?:[ \t]*&gt;)*/gm;
/** A link or image. The URL may hold one level of parentheses, as Wikipedia's do. */
const LINK = /!?\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()|]|\([^\s()|]*\))+)\)/g;
const AUTOLINK = /&lt;(https?:\/\/[^\s|]+?)&gt;/g;
const BOLD_ITALIC = /\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g;
const ITALIC = /(?<![*\w])\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?![*\w])/g;
const BOLD = /\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g;
const STRIKE = /~~(?=\S)(.+?)(?<=\S)~~/g;
/** Stands in for a `*` the converter wrote, so later steps do not read it as markdown. */
const STAR = "";
const HELD = /(\d+)/g;

const TABLE_ROW = /^ {0,3}\|.*\|[ \t]*$/;
const TABLE_RULE = /^ {0,3}\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/;
const CELL_MARKUP = /\*\*|__|`/g;
const COLUMN_GAP = "  ";

const cellsOf = (row: string): string[] =>
  row
    .trim()
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.replace(CELL_MARKUP, "").trim());

/** A markdown table as plain columns lined up with spaces, since Slack has no tables. */
const tableLines = (rows: string[][]): string[] => {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => {
      widths[column] = Math.max(widths[column] ?? 0, cell.length);
    });
  }
  const line = (cells: string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join(COLUMN_GAP)
      .trimEnd();
  const [header = [], ...body] = rows;
  return [
    line(header),
    line(widths.map((width) => "-".repeat(width))),
    ...body.map(line),
  ];
};

/**
 * Splits text outside fenced blocks at its tables: a header row, a rule row
 * and the rows after them. Odd parts are tables, already set as code blocks.
 */
const splitTables = (text: string): string[] => {
  const lines = text.split("\n");
  const parts: string[] = [];
  let prose: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const header = lines[index] ?? "";
    const rule = lines[index + 1] ?? "";
    if (!(TABLE_ROW.test(header) && TABLE_RULE.test(rule))) {
      prose.push(header);
      index += 1;
      continue;
    }
    const rows = [cellsOf(header)];
    index += 2;
    while (index < lines.length && TABLE_ROW.test(lines[index] ?? "")) {
      rows.push(cellsOf(lines[index] ?? ""));
      index += 1;
    }
    parts.push(
      prose.length > 0 ? `${prose.join("\n")}\n` : "",
      tableLines(rows).join("\n")
    );
    prose = [""];
  }
  parts.push(prose.join("\n"));
  return parts;
};

const markdownToMrkdwn = (text: string): string => {
  const held: string[] = [];
  const hold = (mrkdwn: string) => {
    held.push(mrkdwn);
    return `${held.length - 1}`;
  };
  let converted = escapeSlack(text)
    .replace(ESCAPED, (_, character: string) => hold(character))
    // Only the URL is held, so the label is still converted.
    .replace(
      LINK,
      (_, label: string, url: string) => `${hold(`<${url}|`)}${label}>`
    )
    .replace(AUTOLINK, (_, url: string) => hold(`<${url}>`))
    .replace(RULE, "")
    .replace(QUOTE, ">")
    .replace(TASK, (_, indent: string, mark: string) =>
      mark === " " ? `${indent}• ☐ ` : `${indent}• ☑ `
    )
    .replace(BULLET, "$1• ")
    .replace(BOLD_ITALIC, `${STAR}_$1_${STAR}`)
    .replace(ITALIC, "_$1_")
    .replace(
      BOLD,
      (_, stars: string | undefined, bars: string | undefined) =>
        `${STAR}${stars ?? bars}${STAR}`
    )
    .replace(STRIKE, "~$1~")
    .replace(
      HEADING,
      (_, heading: string) => `${STAR}${heading.replaceAll(STAR, "")}${STAR}`
    )
    .replaceAll(STAR, "*");
  // A held URL can hold an escaped character's slot, so restore until none is left.
  while (converted.search(HELD) !== -1) {
    converted = converted.replace(
      HELD,
      (_, index: string) => held[Number(index)] ?? ""
    );
  }
  return converted;
};

/** Prose outside fenced blocks: code spans are only escaped, the rest converted. */
const proseToMrkdwn = (text: string): string =>
  text
    .split(CODE_SPAN)
    .map((part, index) =>
      index % 2 === 1 ? escapeSlack(part) : markdownToMrkdwn(part)
    )
    .join("");

/**
 * Turns the markdown of a room post or reply into Slack's mrkdwn: bold,
 * italics, strikethrough, links, lists, task boxes, quotes and headings, with
 * `&`, `<` and `>` escaped. Code spans and fenced blocks keep their text and
 * are only escaped; a fence loses its language tag, which Slack would show.
 * A table becomes a code block of lined-up columns, since Slack has none.
 */
export const toSlackMrkdwn = (text: string): string =>
  text
    .split(FENCE)
    .flatMap((part, index) =>
      index % 2 === 1
        ? [escapeSlack(part.replace(FENCE_LANGUAGE, "```\n"))]
        : splitTables(part).map((piece, pieceIndex) =>
            pieceIndex % 2 === 1
              ? `\`\`\`\n${escapeSlack(piece)}\n\`\`\``
              : proseToMrkdwn(piece)
          )
    )
    .join("");

/** A well-formed user mention (`<@U…>`) or channel link (`<#C…>`), as `client.ts` passes through. */
const MENTION = /<@[UW][A-Z0-9]{8,}>|<#[CG][A-Z0-9]{8,}>/g;
const SLOT = /\uE000(\d+)\uE000/g;

/**
 * `toSlackMrkdwn` for text that may already hold Slack mentions: each
 * well-formed `<@U…>` or `<#C…>` is kept as written instead of escaped.
 */
export const toSlackMrkdwnKeepingMentions = (text: string): string => {
  const mentions: string[] = [];
  const held = text.replace(MENTION, (mention) => {
    mentions.push(mention);
    return `\uE000${mentions.length - 1}\uE000`;
  });
  return toSlackMrkdwn(held).replace(
    SLOT,
    (_, index: string) => mentions[Number(index)] ?? ""
  );
};
