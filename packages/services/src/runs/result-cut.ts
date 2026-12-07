/** The most of a child's task or result that a parent reads in one go. */
export const RESULT_CHARS = 8000;

/**
 * Cuts `text` to `RESULT_CHARS`. A cut text comes with a notice that gives
 * the full length and, in `rest`, where the whole text is.
 */
export const cutResult = (
  text: string,
  rest: string
): { notice: string | null; text: string } =>
  text.length <= RESULT_CHARS
    ? { notice: null, text }
    : {
        notice: `[Cut at ${RESULT_CHARS} of ${text.length} characters. ${rest}]`,
        text: text.slice(0, RESULT_CHARS),
      };

/** Where a live parent reads the rest: it may read its own subagents' sessions. */
export const readSessionHint = (sessionId: string): string =>
  `Read the rest with read_session on session ${sessionId}.`;

/** The cut text with its notice after it, for a reply that is one string. */
export const cutResultText = (text: string, rest: string): string => {
  const cut = cutResult(text, rest);
  return cut.notice ? `${cut.text}\n\n${cut.notice}` : cut.text;
};
