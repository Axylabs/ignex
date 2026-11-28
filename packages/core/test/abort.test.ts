import { abortedResponse, createApp } from "@ignex/core";
import { describe, expect, it } from "vitest";

describe("abortedResponse (shared pre-abort helper)", () => {
  it("matches the shape the interpreted lifecycle returns for a pre-aborted request", async () => {
    const controller = new AbortController();
    controller.abort();

    const res = await createApp({ handler: () => new Response("ran") }).handler(
      new Request("http://localhost/", { signal: controller.signal }),
    );

    expect(res.status).toBe(abortedResponse().status);
    await expect(res.text()).resolves.toBe("");
  });
});
