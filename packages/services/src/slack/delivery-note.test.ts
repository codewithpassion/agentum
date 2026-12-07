import { describe, expect, test } from "bun:test";
import { deliveryNoteOf } from "./delivery-note.ts";

const payload = (value: Record<string, unknown>) => JSON.stringify(value);

describe("deliveryNoteOf", () => {
  test("names the files that did not reach Slack and says not to claim them", () => {
    const note = deliveryNoteOf(
      payload({
        channel: "C1",
        delivered: true,
        error:
          "daniela-elia-slide.png: TypeError; mack-xue-slide.png: TypeError",
      })
    );
    expect(note).toBe(
      "[These files from your previous reply did not reach Slack: daniela-elia-slide.png: TypeError; mack-xue-slide.png: TypeError. Do not say they were attached. They are still in that run's task folder.]"
    );
  });

  test("leaves out the parts that are not about files", () => {
    expect(
      deliveryNoteOf(
        payload({
          delivered: true,
          error: "connect link: not_in_channel; failure note: ratelimited",
        })
      )
    ).toBeNull();
    expect(
      deliveryNoteOf(
        payload({
          delivered: true,
          error: "connect link: x; report.pdf: too large to upload, over 50 MB",
        })
      )
    ).toContain("report.pdf: too large to upload, over 50 MB.");
  });

  test("a reply that never posted says so", () => {
    expect(
      deliveryNoteOf(payload({ delivered: false, error: "channel_not_found" }))
    ).toBe(
      "[Your previous reply in this thread did not reach Slack (channel_not_found), so neither did its files. Do not say they were sent.]"
    );
  });

  test("a clean delivery, or a payload that cannot be read, gives no note", () => {
    expect(deliveryNoteOf(payload({ delivered: true }))).toBeNull();
    expect(deliveryNoteOf("not json")).toBeNull();
    expect(deliveryNoteOf(null)).toBeNull();
  });
});
