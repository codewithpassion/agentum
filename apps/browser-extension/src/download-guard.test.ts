import { describe, expect, test } from "bun:test";
import {
  activatingKey,
  blocksDownload,
  downloadTargetExpression,
  inlineType,
  isResponseStage,
} from "./download-guard.ts";

const response = (headers: Record<string, string>, status = 200) => ({
  requestId: "1",
  responseHeaders: Object.entries(headers).map(([name, value]) => ({
    name,
    value,
  })),
  responseStatusCode: status,
});

describe("download blocking", () => {
  test("only Response-stage pauses are the adapter's", () => {
    expect(isResponseStage({ requestId: "1" })).toBe(false);
    expect(isResponseStage(response({}))).toBe(true);
    expect(isResponseStage({ responseErrorReason: "Failed" })).toBe(true);
  });

  test.each([
    [{ "Content-Disposition": "attachment; filename=a.bin" }, true],
    [{ "content-disposition": "ATTACHMENT" }, true],
    [{ "content-disposition": "form-data" }, true],
    [
      {
        "content-disposition": "inline; filename=a.pdf",
        "content-type": "application/pdf",
      },
      false,
    ],
    [{ "content-type": "application/octet-stream" }, true],
    [{ "content-type": "application/zip" }, true],
    [{ "content-type": "text/html; charset=utf-8" }, false],
    [{ "content-type": "image/svg+xml" }, false],
    [{ "content-type": "application/ld+json" }, false],
    [{}, true],
  ])("%p blocks: %p", (headers, blocked) => {
    expect(blocksDownload(response(headers))).toBe(blocked);
  });

  test("redirects and failed responses go on", () => {
    expect(
      blocksDownload(response({ "content-type": "application/zip" }, 302))
    ).toBe(false);
    expect(blocksDownload({ responseErrorReason: "Failed" })).toBe(false);
  });

  test("inline types", () => {
    expect(inlineType("TEXT/PLAIN")).toBe(true);
    expect(inlineType("video/mp4")).toBe(true);
    expect(inlineType("application/x-msdownload")).toBe(false);
  });
});

describe("download link input", () => {
  test.each([
    [{ key: "Enter", type: "keyDown" }, true],
    [{ key: " ", type: "rawKeyDown" }, true],
    [{ text: "\r", type: "char" }, true],
    [{ key: "Enter", type: "keyUp" }, false],
    [{ key: "a", type: "keyDown" }, false],
  ])("%p activates: %p", (params, expected) => {
    expect(activatingKey(params)).toBe(expected);
  });

  test.each([null, 10])(
    "returns an opaque frame for debugger inspection, x=%p",
    (x) => {
      const frame = { contentDocument: null, tagName: "IFRAME" };
      const guard = new Function(
        "document",
        `return ${downloadTargetExpression(x, 20)}`
      );
      expect(
        guard({ activeElement: frame, elementFromPoint: () => frame })
      ).toBe(frame);
    }
  );

  test("the guard expression parses for a point and for the focus", () => {
    expect(
      () => new Function(`return ${downloadTargetExpression(10, 20)}`)
    ).not.toThrow();
    expect(
      () => new Function(`return ${downloadTargetExpression(null, 0)}`)
    ).not.toThrow();
  });
});
