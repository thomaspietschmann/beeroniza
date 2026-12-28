import { describe, it, expect } from "vitest";
import { assertPublicUrl, safeFetchImage } from "./http-guard";

describe("http-guard", () => {
  it("rejects private addresses, odd ports and other schemes", async () => {
    await expect(assertPublicUrl("http://127.0.0.1/x.png")).rejects.toThrow("Blocked host");
    await expect(assertPublicUrl("http://169.254.169.254/")).rejects.toThrow("Blocked host");
    await expect(assertPublicUrl("http://10.0.0.1/")).rejects.toThrow("Blocked host");
    await expect(assertPublicUrl("https://1.1.1.1:8443/")).rejects.toThrow("Blocked URL port");
    await expect(assertPublicUrl("ftp://1.1.1.1/")).rejects.toThrow("Blocked URL scheme");
    expect(await safeFetchImage("http://127.0.0.1/x.png")).toBeNull();
  });
});
