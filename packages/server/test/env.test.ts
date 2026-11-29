import { describe, expect, it } from "bun:test";
import { loadEnv } from "../src/env.js";

describe("loadEnv", () => {
  it("refuses to boot with a gateway that is not an https URL, and names the variable", () => {
    expect(() => loadEnv({ PERIL_DATA_DIR: "/tmp/peril-env-test", PERIL_CRONJOB_GATEWAY: "<that-url>" })).toThrow("PERIL_CRONJOB_GATEWAY");
    expect(() => loadEnv({ PERIL_DATA_DIR: "/tmp/peril-env-test", PERIL_COMPOSIO_GATEWAY: "http://api.sprites.dev/x" })).toThrow("PERIL_COMPOSIO_GATEWAY");
  });

  it("accepts a gateway URL and drops a trailing slash", () => {
    const env = loadEnv({ PERIL_DATA_DIR: "/tmp/peril-env-test", PERIL_CRONJOB_GATEWAY: "https://api.sprites.dev/v1/gateway/custom_api/abc/" });
    expect(env.cronJob?.gatewayUrl).toBe("https://api.sprites.dev/v1/gateway/custom_api/abc");
  });
});
