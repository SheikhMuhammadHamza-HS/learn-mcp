import { afterEach, describe, expect, it, vi } from "vitest";
import { safeFetchClientMetadataResource } from "../src/lib/cimd-fetch";

describe("safeFetchClientMetadataResource", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([301, 302, 303, 307, 308])("refuses a %d redirect response", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status, headers: { Location: "https://evil.example/" } }),
    );

    await expect(safeFetchClientMetadataResource("https://client.example/metadata.json")).rejects.toThrow(
      /redirect/i,
    );
  });

  it("lets a 304 Not Modified response through untouched", async () => {
    const notModified = new Response(null, { status: 304 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(notModified);

    const result = await safeFetchClientMetadataResource("https://client.example/metadata.json");

    expect(result.status).toBe(304);
  });

  it("passes a normal 200 response through untouched", async () => {
    const ok = new Response(JSON.stringify({ client_name: "Test Client" }), { status: 200 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok);

    const result = await safeFetchClientMetadataResource("https://client.example/metadata.json");

    expect(result.status).toBe(200);
  });

  it("calls fetch with redirect: manual", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));

    await safeFetchClientMetadataResource("https://client.example/metadata.json", {
      headers: { Accept: "application/json" },
    });

    expect(spy).toHaveBeenCalledWith(
      "https://client.example/metadata.json",
      expect.objectContaining({ redirect: "manual", headers: { Accept: "application/json" } }),
    );
  });
});
