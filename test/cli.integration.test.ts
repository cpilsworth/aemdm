import { describe, expect, test, vi } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/cli.js";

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

describe("cli integration", () => {
  const env = {
    AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com",
    AEMDM_IMS_TOKEN: "test-token",
    AEMDM_API_KEY: "test-api-key",
  };

  test("authenticated asset get fetches metadata to resolve mime type for images", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          assetId: "urn:aaid:aem:1234",
          repositoryMetadata: { "dc:format": "image/jpeg" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1234", "--auth"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/as/asset.png",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("authenticated asset get uses original route for document mime type", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          assetId: "urn:aaid:aem:1234",
          repositoryMetadata: { "dc:format": "application/pdf" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1234", "--auth"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/original/as/asset",
    );
  });

  test("unauthenticated asset get without format errors", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();

    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1234"], {
      env: { AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com" },
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl: vi.fn(),
    });

    expect(exitCode).toBe(1);
    expect(stderr.toString()).toContain("--format");
  });

  test("unauthenticated asset get with explicit format prints URL", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();

    const exitCode = await runCli(["asset", "--format", "webp", "get", "urn:aaid:aem:1234"], {
      env: { AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com" },
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl: vi.fn(),
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/as/asset.webp",
    );
  });

  test("asset get with --mime-type skips metadata call", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn();

    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1234", "--mime-type", "application/pdf"],
      {
        env: { AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com" },
        stdout: stdout as never,
        stderr: stderr as never,
        fetchImpl,
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/original/as/asset",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("asset get with --mime-type image prints image URL", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn();

    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1234", "--mime-type", "image/jpeg"],
      {
        env: { AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com" },
        stdout: stdout as never,
        stderr: stderr as never,
        fetchImpl,
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/as/asset.png",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("prints skill guidance for LLM usage", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();

    const exitCode = await runCli(["--skill"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl: vi.fn(),
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toContain("Purpose:");
    expect(stdout.toString()).toContain("aemdm asset get <assetId>");
    expect(stdout.toString()).toContain("aemdm token generate");
    expect(stdout.toString()).toContain("~/.config/aemdm/config.json");
    expect(stdout.toString()).toContain("Search uses the default API key asset_search_service");
    expect(stdout.toString()).toContain("Restricted binary delivery needs either an authorized IMS token or a delivery token.");
    expect(stdout.toString()).toContain("--valid-for is 1-3599 seconds (default 300)");
    expect(stdout.toString()).toContain("?token=sd:<token> (URL-encoded)");
    expect(stdout.toString()).toContain("--token and --generate-token cannot be combined with each other or with --metadata.");
    expect(stdout.toString()).toContain("LLM usage guidance:");
    expect(stdout.toString()).toContain("There is no --query flag on aemdm search.");
    expect(stdout.toString()).toContain('aemdm search --text "hero images" --json');
    expect(stderr.toString()).toBe("");
  });

  test("delivery-token skill example sends a qualified IMS group", async () => {
    const skill = new MemoryStream();
    await runCli(["--skill"], {
      env, stdout: skill as never, stderr: new MemoryStream() as never, fetchImpl: vi.fn(),
    });
    const example = skill.toString().split("\n")
      .find((line) => line.startsWith("- aemdm token generate --asset-id "));
    expect(example).toBeDefined();

    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ token: "test-delivery-token" }), { status: 200 }),
    );
    const stderr = new MemoryStream();
    const exitCode = await runCli(example!.trim().split(/\s+/).slice(2), {
      env, stdout: new MemoryStream() as never, stderr: stderr as never, fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stderr.toString()).toBe("");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toMatchObject({
      assetIds: ["urn:aaid:aem:1234"],
      subjectAttributes: { id: "user123", groups: ["0123456789ABCDEF@AdobeOrg:123456"] },
    });
  });

  test("prints help with a zero exit code", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();

    const exitCode = await runCli(["--help"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl: vi.fn(),
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toContain("Usage: aemdm");
    expect(stderr.toString()).toBe("");
  });

  test("saves bucket to profile config when provided alone", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "aemdm-home-"));

    const exitCode = await runCli(["--bucket", "delivery-p123-e456.adobeaemcloud.com"], {
      env: { HOME: tempDir },
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl: vi.fn(),
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toContain("Saved bucket:");
    expect(stderr.toString()).toBe("");
  });

  test("uses saved profile bucket when no flag or env bucket is provided", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "aemdm-home-"));

    await runCli(["--bucket", "delivery-p123-e456.adobeaemcloud.com"], {
      env: { HOME: tempDir },
      stdout: new MemoryStream() as never,
      stderr: new MemoryStream() as never,
      fetchImpl: vi.fn(),
    });

    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          assetId: "urn:aaid:aem:1234",
          repositoryMetadata: { "dc:format": "image/png" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1234", "--auth"], {
      env: {
        HOME: tempDir,
        AEMDM_IMS_TOKEN: "test-token",
        AEMDM_API_KEY: "test-api-key",
      },
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/as/asset.png",
    );
  });

  test("prints metadata by asset ID", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ assetId: "urn:aaid:aem:1234", ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1234", "--metadata", "--auth"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toContain('"ok": true');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("prints basic public metadata by asset ID when no token is provided", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "image/webp",
          "Content-Length": "12345",
          "ETag": "\"asset-etag\"",
          "Cache-Control": "max-age=600",
        },
      }),
    );

    const exitCode = await runCli(["asset", "get", "urn:aaid:aem:1234", "--metadata"], {
      env: {
        AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com",
      },
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toContain('"mode": "basic"');
    expect(stdout.toString()).toContain('"auth": "public"');
    expect(stdout.toString()).toContain('"contentType": "image/webp"');
    expect(stdout.toString()).toContain('"contentLength": 12345');
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:1234/as/asset.png",
      { method: "HEAD" },
    );
    expect(stderr.toString()).toBe("");
  });

  test("downloads a public asset without a token", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "aemdm-public-binary-"));
    const outputPath = path.join(tempDir, "asset.bin");
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("public-bytes", {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      }),
    );

    const exitCode = await runCli(
      ["asset", "get", "urn:aaid:aem:1234", "--binary", "--output", outputPath],
      {
        env: {
          AEMDM_BUCKET: "delivery-p123-e456.adobeaemcloud.com",
        },
        stdout: stdout as never,
        stderr: stderr as never,
        fetchImpl,
      },
    );

    expect(exitCode).toBe(0);
    expect(await readFile(outputPath, "utf8")).toBe("public-bytes");
  });

  test("downloads original binary to a file", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "aemdm-binary-"));
    const outputPath = path.join(tempDir, "asset.bin");
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("asset-bytes", {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      }),
    );

    const exitCode = await runCli(
      [
        "asset",
        "get",
        "urn:aaid:aem:1234",
        "--original",
        "--binary",
        "--output",
        outputPath,
      ],
      {
        env,
        stdout: stdout as never,
        stderr: stderr as never,
        fetchImpl,
      },
    );

    expect(exitCode).toBe(0);
    expect(await readFile(outputPath, "utf8")).toBe("asset-bytes");
  });

  test("searches by metadata and resolves first result to a URL", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          hits: {
            results: [
              {
                assetId: "urn:aaid:aem:abcd",
                repositoryMetadata: {
                  "repo:name": "hero.jpg",
                  "dc:format": "image/jpeg",
                },
                assetMetadata: {
                  "dc:title": "Hero",
                },
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const exitCode = await runCli(
      [
        "search",
        "--where",
        "x:y=z",
        "--first-url",
        "--format",
        "webp",
        "--width",
        "600",
      ],
      {
        env,
        stdout: stdout as never,
        stderr: stderr as never,
        fetchImpl,
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(
      "https://delivery-p123-e456.adobeaemcloud.com/adobe/assets/urn:aaid:aem:abcd/as/asset.webp?width=600",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("prints the first matching asset id", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          hits: {
            results: [
              { assetId: "urn:aaid:aem:first" },
              { assetId: "urn:aaid:aem:second" },
            ],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const exitCode = await runCli(["search", "--text", "hero", "--first-id"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe("urn:aaid:aem:first");
    expect(stderr.toString()).toBe("");
  });

  test("prints one asset id per line for ids-only mode", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          hits: {
            results: [
              { assetId: "urn:aaid:aem:first" },
              { assetId: "urn:aaid:aem:second" },
            ],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const exitCode = await runCli(["search", "--text", "hero", "--ids-only"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toBe("urn:aaid:aem:first\nurn:aaid:aem:second\n");
    expect(stderr.toString()).toBe("");
  });

  test("prints raw search response json", async () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          hits: {
            results: [{ assetId: "urn:aaid:aem:first" }],
          },
          search_metadata: {
            count: 1,
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const exitCode = await runCli(["search", "--text", "hero", "--json"], {
      env,
      stdout: stdout as never,
      stderr: stderr as never,
      fetchImpl,
    });

    expect(exitCode).toBe(0);
    expect(stdout.toString()).toContain('"assetId": "urn:aaid:aem:first"');
    expect(stdout.toString()).toContain('"count": 1');
    expect(stderr.toString()).toBe("");
  });
});
