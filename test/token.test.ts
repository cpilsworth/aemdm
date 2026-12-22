import { describe, expect, test, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { buildTokenRequest } from "../src/lib/token.js";

class MemoryStream {
  private chunks: string[] = [];
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }
  toString(): string {
    return this.chunks.join("");
  }
}

const env = {
  AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com",
  AEMDM_IMS_TOKEN: "test-token",
};

const tokenResponse = () =>
  new Response(JSON.stringify({ token: "abc123", expires: "2026-01-01T00:00:00.000Z" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

describe("buildTokenRequest", () => {
  test("builds subject attributes", () => {
    expect(buildTokenRequest({
      assetIds: ["a", "a", "b"],
      subjectId: "u1",
      username: "jane",
      groups: ["g1"],
      attributes: ["department=Eng", "x=a=b"],
      validFor: 900,
    })).toEqual({
      assetIds: ["a", "b"],
      subjectAttributes: {
        id: "u1",
        username: "jane",
        groups: ["g1"],
        additionalAttributes: { department: "Eng", x: "a=b" },
      },
      validFor: 900,
    });
  });

  test("request without assets is repository-wide", () => {
    expect(buildTokenRequest({ subjectId: "u1" })).toEqual({ subjectAttributes: { id: "u1", groups: [] } });
  });

  test("requires a subject id", () => {
    expect(() => buildTokenRequest({})).toThrow(/--subject-id is required/);
  });

  test("validates inputs", () => {
    expect(() => buildTokenRequest({ username: "jane" })).toThrow(/--subject-id/);
    expect(() => buildTokenRequest({ subjectId: "u", validFor: 3600 })).toThrow(/valid-for/);
    expect(() => buildTokenRequest({ subjectId: "u", assetIds: Array.from({ length: 11 }, (_, i) => `a${i}`) })).toThrow(/10/);
    expect(() => buildTokenRequest({ subjectId: "u", attributes: ["bad"] })).toThrow(/key=value/);
  });

});

describe("token cli", () => {
  test("token generate posts request and prints token", async () => {
    const stdout = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(tokenResponse());

    const exitCode = await runCli(
      ["token", "generate", "--asset-id", "urn:aaid:aem:1", "--subject-id", "u1", "--group", "g1", "--valid-for", "600"],
      { env, stdout: stdout as never, stderr: new MemoryStream() as never, fetchImpl },
    );

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe("abc123");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/token");
    expect(init.method).toBe("POST");
    expect((init.headers as Headers).get("Authorization")).toBe("Bearer test-token");
    expect(JSON.parse(init.body)).toEqual({
      assetIds: ["urn:aaid:aem:1"],
      subjectAttributes: { id: "u1", groups: ["g1"] },
      validFor: 600,
    });
  });

  test("token generate --json prints full response", async () => {
    const stdout = new MemoryStream();
    const exitCode = await runCli(["token", "generate", "--subject-id", "u1", "--json"], {
      env, stdout: stdout as never, stderr: new MemoryStream() as never, fetchImpl: vi.fn().mockResolvedValue(tokenResponse()),
    });
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.toString())).toEqual({ token: "abc123", expires: "2026-01-01T00:00:00.000Z" });
  });

  test("asset get --generate-token prints a URL carrying the sd: token", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(tokenResponse());

    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1", "--format", "webp", "--width", "100", "--auth", "--generate-token", "--subject-id", "u1"],
      { env, stdout: stdout as never, stderr: stderr as never, fetchImpl },
    );

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1/as/asset.webp?width=100&token=sd%3Aabc123",
    );
    expect(stderr.toString()).toBe("");
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      assetIds: ["urn:aaid:aem:1"],
      subjectAttributes: { id: "u1", groups: [] },
    });
  });

  test("asset get --token puts the token in the URL on binary download, without IMS auth", async () => {
    const stdout = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(new Response("IMG", { status: 200 }));
    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1", "--format", "png", "--token", "xyz", "--auth", "--binary", "--output", "-"],
      { env, stdout: stdout as never, stderr: new MemoryStream() as never, fetchImpl },
    );
    expect(exitCode).toBe(0);
    expect(stdout.toString()).toBe("IMG");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1/as/asset.png?token=sd%3Axyz");
    const headers = init.headers as Headers;
    expect(headers.get("X-Adobe-Subject-Token")).toBeNull();
    expect(headers.get("Authorization")).toBeNull();
  });


  test("subject flags require --generate-token", async () => {
    const stderr = new MemoryStream();
    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1", "--format", "png", "--subject-id", "u1"], {
      env, stdout: new MemoryStream() as never, stderr: stderr as never, fetchImpl: vi.fn(),
    });
    expect(exitCode).toBe(1);
    expect(stderr.toString()).toMatch(/require --generate-token/);
  });
});

describe("delivery token handling", () => {
  test("does not repeat an sd: prefix, and works on the original route", async () => {
    const stdout = new MemoryStream();
    await runCli(["asset", "get", "urn:aaid:aem:1", "--original", "--token", "sd:xyz"], {
      env, stdout: stdout as never, stderr: new MemoryStream() as never, fetchImpl: vi.fn(),
    });
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1/original/as/asset?token=sd%3Axyz",
    );
  });

  test("redacts the token in HTTP errors", async () => {
    const stderr = new MemoryStream();
    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1", "--format", "png", "--width", "10", "--token", "secretvalue", "--binary", "--output", "-"],
      {
        env, stdout: new MemoryStream() as never, stderr: stderr as never,
        fetchImpl: vi.fn().mockResolvedValue(new Response("nope", { status: 404 })),
      },
    );
    expect(exitCode).toBe(1);
    expect(stderr.toString()).toContain("?width=10&token=<redacted>");
    expect(stderr.toString()).not.toContain("secretvalue");
  });

  test("warns about an IMS group ID without its org", async () => {
    const stderr = new MemoryStream();
    await runCli(["token", "generate", "--subject-id", "u1", "--group", "123456", "--group", "ORG@AdobeOrg:123456"], {
      env, stdout: new MemoryStream() as never, stderr: stderr as never,
      fetchImpl: vi.fn().mockResolvedValue(tokenResponse()),
    });
    expect(stderr.toString().match(/warning:/g)).toHaveLength(1);
    expect(stderr.toString()).toContain("<orgId>@AdobeOrg:123456");
  });
});

describe("default auth", () => {
  test("asset get does not send env IMS token without --auth", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("IMG", { status: 200 }));
    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1", "--format", "avif", "--binary", "--output", "-"],
      { env, stdout: new MemoryStream() as never, stderr: new MemoryStream() as never, fetchImpl },
    );
    expect(exitCode).toBe(0);
    expect((fetchImpl.mock.calls[0][1].headers as Headers).get("Authorization")).toBeNull();
  });

  test("asset get --auth sends env IMS token", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("IMG", { status: 200 }));
    await runCli(
      ["asset", "get", "urn:aaid:aem:1", "--format", "avif", "--auth", "--binary", "--output", "-"],
      { env, stdout: new MemoryStream() as never, stderr: new MemoryStream() as never, fetchImpl },
    );
    expect((fetchImpl.mock.calls[0][1].headers as Headers).get("Authorization")).toBe("Bearer test-token");
  });

  test("--auth without any token errors", async () => {
    const stderr = new MemoryStream();
    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1", "--format", "png", "--auth"], {
      env: { AEMDM_BUCKET: env.AEMDM_BUCKET, AEMDM_CONFIG_PATH: "/tmp/aemdm-none.json" },
      stdout: new MemoryStream() as never, stderr: stderr as never, fetchImpl: vi.fn(),
    });
    expect(exitCode).toBe(1);
    expect(stderr.toString()).toMatch(/no IMS token was found/);
  });
});
