#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };
import { Command, CommanderError, Option } from "commander";
import { z } from "zod";
import {
  CliError,
  normalizeBucket,
  request,
  requestJson,
  resolveBucket,
  resolveOptionalImsToken,
  resolveSearchAuth,
} from "./lib/client.js";
import {
  readProfileConfig,
  writeProfileConfig,
} from "./lib/config.js";
import {
  buildAssetUrl,
  withDeliveryToken,
  buildMetadataUrl,
  deliveryFormatSchema,
  resolveDimensions,
} from "./lib/delivery.js";
import {
  buildSearchRequest,
  getAssetIdFromHit,
  loadRawQuery,
  type SearchResponse,
} from "./lib/search.js";
import {
  bareImsGroupIds,
  buildTokenRequest,
  generateToken,
  tokenExpiry,
} from "./lib/token.js";
import {
  formatSearchResults,
  writeBinaryOutput,
  writeJson,
  writeLine,
} from "./lib/output.js";

type Runtime = {
  env: NodeJS.ProcessEnv;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  fetchImpl: typeof fetch;
  verbose: boolean;
};

function verbose(runtime: Runtime, message: string): void {
  if (runtime.verbose) {
    writeLine(runtime.stderr, `[verbose] ${message}`);
  }
}

type AssetGetOptions = {
  bucket?: string;
  format?: string;
  size?: string;
  width?: number;
  height?: number;
  quality?: number;
  maxQuality?: number;
  seoName?: string;
  original?: boolean;
  binary?: boolean;
  output?: string;
  metadata?: boolean;
  imsToken?: string;
  mimeType?: string;
  auth?: boolean;
  token?: string;
  generateToken?: boolean;
  subjectId?: string;
  username?: string;
  group?: string[];
  attribute?: string[];
  validFor?: number;
};

type TokenGenerateOptions = {
  bucket?: string;
  imsToken?: string;
  assetId?: string[];
  subjectId?: string;
  username?: string;
  group?: string[];
  attribute?: string[];
  validFor?: number;
  json?: boolean;
};

type SearchOptions = {
  bucket?: string;
  imsToken?: string;
  apiKey?: string;
  text?: string;
  where?: string[];
  limit?: number;
  cursor?: string;
  field?: string[];
  sort?: string[];
  rawQuery?: string;
  json?: boolean;
  idsOnly?: boolean;
  firstId?: boolean;
  firstUrl?: boolean;
  firstMetadata?: boolean;
  firstBinary?: boolean;
  output?: string;
  format?: string;
  size?: string;
  width?: number;
  height?: number;
  quality?: number;
  maxQuality?: number;
  seoName?: string;
  original?: boolean;
};

const numberOption = (flagName: string) => (value: string) => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new CliError(`${flagName} must be an integer.`);
  }

  return parsed;
};

const collectValues = (value: string, previous: string[] = []) => [...previous, value];

const assetGetSchema = z
  .object({
    bucket: z.string().optional(),
    format: deliveryFormatSchema.optional(),
    size: z.string().optional(),
    width: z.number().int().min(1).optional(),
    height: z.number().int().min(1).optional(),
    quality: z.number().int().min(1).max(100).optional(),
    maxQuality: z.number().int().min(1).max(100).optional(),
    seoName: z.string().trim().min(1).default("asset"),
    original: z.boolean().default(false),
    binary: z.boolean().default(false),
    output: z.string().optional(),
    metadata: z.boolean().default(false),
    imsToken: z.string().optional(),
    mimeType: z.string().optional(),
    auth: z.boolean().default(false),
    token: z.string().optional(),
    generateToken: z.boolean().default(false),
    subjectId: z.string().optional(),
    username: z.string().optional(),
    group: z.array(z.string()).default([]),
    attribute: z.array(z.string()).default([]),
    validFor: z.number().int().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.token && value.generateToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--token and --generate-token cannot be used together.",
        path: ["token"],
      });
    }

    if ((value.token || value.generateToken) && value.metadata) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--token and --generate-token cannot be used with --metadata.",
        path: ["token"],
      });
    }

    const subjectFlags = value.subjectId !== undefined || value.username !== undefined ||
      value.group.length > 0 || value.attribute.length > 0 || value.validFor !== undefined;
    if (subjectFlags && !value.generateToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--subject-id, --username, --group, --attribute, and --valid-for require --generate-token.",
        path: ["generateToken"],
      });
    }

    if (value.metadata && value.output) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--output cannot be used with --metadata.",
        path: ["output"],
      });
    }

    if (value.metadata && value.binary) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--metadata and --binary cannot be used together.",
        path: ["binary"],
      });
    }

    if (value.metadata && value.original) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--metadata and --original cannot be used together.",
        path: ["original"],
      });
    }

    if (value.metadata && (value.format || value.size || value.width || value.height || value.quality || value.maxQuality)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--metadata cannot be combined with delivery modifier flags.",
        path: ["metadata"],
      });
    }

    if (value.binary && !value.output) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--output is required when using --binary. Use --output - for stdout.",
        path: ["output"],
      });
    }

    if (value.original && (value.format || value.size || value.width || value.height || value.quality || value.maxQuality)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--original cannot be combined with delivery modifier flags.",
        path: ["original"],
      });
    }
  });

const searchSchema = z
  .object({
    bucket: z.string().optional(),
    imsToken: z.string().optional(),
    apiKey: z.string().optional(),
    text: z.string().optional(),
    where: z.array(z.string()).default([]),
    limit: z.number().int().min(0).max(1000).optional(),
    cursor: z.string().optional(),
    field: z.array(z.string()).default([]),
    sort: z.array(z.string()).default([]),
    rawQuery: z.string().optional(),
    json: z.boolean().default(false),
    idsOnly: z.boolean().default(false),
    firstId: z.boolean().default(false),
    firstUrl: z.boolean().default(false),
    firstMetadata: z.boolean().default(false),
    firstBinary: z.boolean().default(false),
    output: z.string().optional(),
    format: deliveryFormatSchema.optional(),
    size: z.string().optional(),
    width: z.number().int().min(1).optional(),
    height: z.number().int().min(1).optional(),
    quality: z.number().int().min(1).max(100).optional(),
    maxQuality: z.number().int().min(1).max(100).optional(),
    seoName: z.string().trim().min(1).default("asset"),
    original: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    const firstModeCount = [value.firstId, value.firstUrl, value.firstMetadata, value.firstBinary]
      .filter(Boolean).length;
    if (firstModeCount > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Use only one of --first-id, --first-url, --first-metadata, or --first-binary.",
        path: ["firstId"],
      });
    }

    const outputModeCount = [value.json, value.idsOnly, firstModeCount > 0].filter(Boolean).length;
    if (outputModeCount > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Use only one of --json, --ids-only, or a --first-* option.",
        path: ["json"],
      });
    }

    if (value.firstBinary && !value.output) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--output is required when using --first-binary. Use --output - for stdout.",
        path: ["output"],
      });
    }

    if (!value.firstBinary && value.output) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--output is only valid with --first-binary.",
        path: ["output"],
      });
    }

    if (value.rawQuery && (value.text || value.where.length > 0 || value.field.length > 0 || value.sort.length > 0 || value.limit !== undefined || value.cursor)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--raw-query cannot be combined with --text, --where, --field, --sort, --limit, or --cursor.",
        path: ["rawQuery"],
      });
    }

    if (value.original && (value.format || value.size || value.width || value.height || value.quality || value.maxQuality)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "--original cannot be combined with delivery modifier flags.",
        path: ["original"],
      });
    }
  });

function parseWithSchema<T>(schema: z.ZodType<T>, options: unknown): T {
  const result = schema.safeParse(options);
  if (!result.success) {
    throw new CliError(result.error.issues.map((issue) => issue.message).join("\n"));
  }

  return result.data;
}

function warnBareGroupIds(groups: string[] | undefined, runtime: Runtime): void {
  for (const group of bareImsGroupIds(groups)) {
    writeLine(runtime.stderr, `warning: --group ${group} looks like an IMS group ID without its org. Use <orgId>@AdobeOrg:${group}.`);
  }
}

async function handleAssetGet(
  assetId: string,
  options: AssetGetOptions,
  runtime: Runtime,
): Promise<void> {
  const parsed = parseWithSchema(assetGetSchema, options);
  const profile = await readProfileConfig(runtime.env);
  const baseUrl = resolveBucket(parsed.bucket, runtime.env, profile.bucket);
  // Asset delivery is anonymous by default. An IMS token is only used when
  // passed explicitly with --ims-token, or when --auth opts in to the
  // AEMDM_IMS_TOKEN env var / saved profile token.
  const imsToken = parsed.imsToken ??
    (parsed.auth ? resolveOptionalImsToken(undefined, runtime.env, profile.imsToken) : undefined);
  if (parsed.auth && !imsToken) {
    throw new CliError("--auth was given but no IMS token was found. Use --ims-token, set AEMDM_IMS_TOKEN, or save one with `aemdm --ims-token <token>`.");
  }
  const dimensions = resolveDimensions(parsed.size, parsed.width, parsed.height);

  verbose(runtime, `bucket: ${baseUrl}`);
  verbose(runtime, `asset:  ${assetId}`);
  if (imsToken) verbose(runtime, `auth:   IMS token provided`);
  if (dimensions.width || dimensions.height) {
    verbose(runtime, `dimensions: ${dimensions.width ?? "auto"}x${dimensions.height ?? "auto"}`);
  }
  if (parsed.format) verbose(runtime, `format: ${parsed.format}`);
  if (parsed.quality) verbose(runtime, `quality: ${parsed.quality}`);

  if (parsed.metadata) {
    const metadata = imsToken
      ? await requestJson(buildMetadataUrl(baseUrl, assetId), {
          imsToken,
          fetchImpl: runtime.fetchImpl,
        })
      : await fetchBasicAssetMetadata(assetId, baseUrl, runtime);
    writeJson(runtime.stdout, metadata);
    return;
  }

  let mimeType: string | undefined = parsed.mimeType;
  if (!parsed.original && !parsed.format && !parsed.binary && !mimeType) {
    if (imsToken) {
      const metadata = await requestJson(buildMetadataUrl(baseUrl, assetId), {
        imsToken,
        fetchImpl: runtime.fetchImpl,
      }) as Record<string, Record<string, string>>;
      mimeType = metadata?.repositoryMetadata?.["dc:format"];
      if (mimeType) verbose(runtime, `detected mime type: ${mimeType}`);
    } else {
      throw new CliError(
        "Cannot determine asset type without authentication. " +
        "Provide --format for images, --original for documents, --mime-type, or --auth / --ims-token to auto-detect.",
      );
    }
  }

  const url = buildAssetUrl(baseUrl, {
    assetId,
    seoName: parsed.seoName,
    format: parsed.format,
    width: dimensions.width,
    height: dimensions.height,
    quality: parsed.quality,
    maxQuality: parsed.maxQuality,
    original: parsed.original,
    mimeType,
  });

  let deliveryToken = parsed.token;
  if (parsed.generateToken) {
    if (!imsToken) {
      throw new CliError("--generate-token requires an IMS token. Use --ims-token <token>, or --auth to use AEMDM_IMS_TOKEN / the saved profile token.");
    }
    warnBareGroupIds(parsed.group, runtime);
    const tokenBody = buildTokenRequest({
      assetIds: [assetId],
      subjectId: parsed.subjectId,
      username: parsed.username,
      groups: parsed.group,
      attributes: parsed.attribute,
      validFor: parsed.validFor,
    });
    verbose(runtime, `token:  POST ${baseUrl}/token`);
    const generated = await generateToken(baseUrl, imsToken, tokenBody, runtime.fetchImpl);
    verbose(runtime, `token expires: ${tokenExpiry(generated) ?? "unknown"}`);
    deliveryToken = generated.token;
  }

  const deliveryUrl = deliveryToken ? withDeliveryToken(url, deliveryToken) : url;

  if (!parsed.binary) {
    writeLine(runtime.stdout, deliveryUrl);
    return;
  }

  // A delivery token identifies its own subject, so the IMS token is not sent with it.
  const response = await request(deliveryUrl, {
    imsToken: deliveryToken ? undefined : imsToken,
    fetchImpl: runtime.fetchImpl,
  });
  await writeBinaryOutput(response, parsed.output!, runtime.stdout);
}

async function handleTokenGenerate(options: TokenGenerateOptions, runtime: Runtime): Promise<void> {
  const profile = await readProfileConfig(runtime.env);
  const baseUrl = resolveBucket(options.bucket, runtime.env, profile.bucket);
  const imsToken = resolveOptionalImsToken(options.imsToken, runtime.env, profile.imsToken);
  if (!imsToken) {
    throw new CliError("Missing IMS token. Use --ims-token or set AEMDM_IMS_TOKEN.");
  }

  warnBareGroupIds(options.group, runtime);
  const body = buildTokenRequest({
    assetIds: options.assetId,
    subjectId: options.subjectId,
    username: options.username,
    groups: options.group,
    attributes: options.attribute,
    validFor: options.validFor,
  });

  verbose(runtime, `bucket: ${baseUrl}`);
  verbose(runtime, `token:  POST ${baseUrl}/token`);
  verbose(runtime, `scope:  ${body.assetIds ? body.assetIds.join(", ") : "repository-wide"}`);

  const response = await generateToken(baseUrl, imsToken, body, runtime.fetchImpl);
  if (options.json) {
    writeJson(runtime.stdout, response);
    return;
  }

  writeLine(runtime.stdout, response.token);
  verbose(runtime, `expires: ${tokenExpiry(response) ?? "unknown"}`);
}

async function buildSearchBody(parsed: z.infer<typeof searchSchema>) {
  if (parsed.rawQuery) {
    return loadRawQuery(parsed.rawQuery);
  }

  return buildSearchRequest({
    text: parsed.text,
    where: parsed.where,
    fields: parsed.field,
    sort: parsed.sort,
    limit: parsed.limit,
    cursor: parsed.cursor,
  });
}

async function handleSearch(options: SearchOptions, runtime: Runtime): Promise<void> {
  const parsed = parseWithSchema(searchSchema, options);
  const profile = await readProfileConfig(runtime.env);
  const baseUrl = resolveBucket(parsed.bucket, runtime.env, profile.bucket);
  const { imsToken, apiKey } = resolveSearchAuth(parsed.imsToken, parsed.apiKey, runtime.env, profile.imsToken);
  const searchBody = await buildSearchBody(parsed);
  const searchUrl = `${baseUrl}/search`;

  verbose(runtime, `bucket:   ${baseUrl}`);
  verbose(runtime, `search:   POST ${searchUrl}`);
  verbose(runtime, `api-key:  ${apiKey}`);
  verbose(runtime, `auth:     IMS token provided`);
  if (parsed.text) verbose(runtime, `text:     "${parsed.text}"`);
  if (parsed.where.length > 0) verbose(runtime, `where:    ${parsed.where.join(", ")}`);
  if (parsed.limit !== undefined) verbose(runtime, `limit:    ${parsed.limit}`);
  if (parsed.rawQuery) verbose(runtime, `raw-query: ${parsed.rawQuery}`);

  const response = await requestJson<SearchResponse>(searchUrl, {
    method: "POST",
    imsToken,
    apiKey,
    jsonBody: searchBody,
    fetchImpl: runtime.fetchImpl,
  });

  const resultCount = response.hits?.results?.length ?? 0;
  const totalCount = response.search_metadata?.totalCount?.total;
  verbose(runtime, `results:  ${resultCount} returned${totalCount !== undefined ? ` (${totalCount} total)` : ""}`);

  if (parsed.json) {
    writeJson(runtime.stdout, response);
    return;
  }

  if (parsed.idsOnly) {
    const hits = response.hits?.results ?? [];
    for (const hit of hits) {
      writeLine(runtime.stdout, getAssetIdFromHit(hit));
    }
    return;
  }

  const firstHit = response.hits?.results?.[0];
  if (parsed.firstId || parsed.firstUrl || parsed.firstMetadata || parsed.firstBinary) {
    if (!firstHit) {
      throw new CliError("No search results found for the requested first-result action.");
    }

    const assetId = getAssetIdFromHit(firstHit);

    if (parsed.firstId) {
      writeLine(runtime.stdout, assetId);
      return;
    }

    if (parsed.firstMetadata) {
      const metadata = await requestJson(buildMetadataUrl(baseUrl, assetId), {
        imsToken,
        fetchImpl: runtime.fetchImpl,
      });
      writeJson(runtime.stdout, metadata);
      return;
    }

    const dimensions = resolveDimensions(parsed.size, parsed.width, parsed.height);
    const mimeType = firstHit.repositoryMetadata?.["dc:format"] as string | undefined;
    const assetUrl = buildAssetUrl(baseUrl, {
      assetId,
      seoName: parsed.seoName,
      format: parsed.format,
      width: dimensions.width,
      height: dimensions.height,
      quality: parsed.quality,
      maxQuality: parsed.maxQuality,
      original: parsed.original,
      mimeType,
    });

    if (parsed.firstUrl) {
      writeLine(runtime.stdout, assetUrl);
      return;
    }

    const binaryResponse = await request(assetUrl, {
      imsToken,
      fetchImpl: runtime.fetchImpl,
    });
    await writeBinaryOutput(binaryResponse, parsed.output!, runtime.stdout);
    return;
  }

  writeLine(runtime.stdout, formatSearchResults(response));
}

async function fetchBasicAssetMetadata(
  assetId: string,
  baseUrl: string,
  runtime: Runtime,
): Promise<Record<string, unknown>> {
  const url = buildAssetUrl(baseUrl, { assetId });
  let response = await runtime.fetchImpl(url, { method: "HEAD" });

  // Some delivery endpoints may not support HEAD, so fall back to GET and
  // discard the body after reading the headers.
  if (response.status === 405 || response.status === 501) {
    response = await runtime.fetchImpl(url);
    await response.body?.cancel();
  }

  if (!response.ok) {
    throw new CliError(
      `Unable to fetch public metadata for ${url}: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const contentLengthHeader = response.headers.get("content-length");
  const contentLength = contentLengthHeader === null ? undefined : Number(contentLengthHeader);

  return {
    mode: "basic",
    assetId,
    publicUrl: response.url || url,
    contentType: response.headers.get("content-type") ?? undefined,
    contentDisposition: response.headers.get("content-disposition") ?? undefined,
    etag: response.headers.get("etag") ?? undefined,
    cacheControl: response.headers.get("cache-control") ?? undefined,
    contentLength: Number.isFinite(contentLength) ? contentLength : undefined,
    auth: "public",
  };
}

function configureCommonDeliveryOptions(command: Command): Command {
  return command
    .addOption(new Option("--format <format>", "Output format").choices(deliveryFormatSchema.options))
    .option("--size <WxH>", "Convenience image size, for example 300x200, 300x, or x200")
    .option("--width <px>", "Output width in pixels", numberOption("--width"))
    .option("--height <px>", "Output height in pixels", numberOption("--height"))
    .option("--quality <1-100>", "Output quality", numberOption("--quality"))
    .option("--max-quality <1-100>", "Max dynamic quality", numberOption("--max-quality"))
    .option("--seo-name <name>", "SEO name for transformed/original routes", "asset")
    .option("--original", "Use the original binary route");
}

function buildProgram(runtime: Runtime): Command {
  const program = new Command();
  program
    .name("aemdm")
    .description(`CLI for Adobe Dynamic Media with OpenAPI v${pkg.version}`)
    .version(pkg.version)
    .showHelpAfterError()
    .option("-v, --verbose", "Show additional diagnostic output")
    .addHelpText("after", `
Bucket:
  Most commands need a delivery bucket. Provide it in one of three ways:
    1. --bucket delivery-p123-e456.adobeaemcloud.com  (per-command flag)
    2. AEMDM_BUCKET environment variable
    3. Save a default:  aemdm --bucket delivery-p123-e456.adobeaemcloud.com
       This writes to ~/.aemdm/config.json and is used when no flag or env var is set.

Authentication:
  asset get is anonymous by default and never sends an IMS token unless you pass
  --auth (use AEMDM_IMS_TOKEN or the saved profile token) or --ims-token <token>.
  Public asset URLs and basic metadata (HEAD-based) require no authentication.
  Full metadata, restricted assets, token generation, and search need an IMS token:
    1. --ims-token <token>  (per-command flag)
    2. AEMDM_IMS_TOKEN environment variable
    3. Save a default:  aemdm --ims-token <token>
       This writes the token to ~/.aemdm/config.json for reuse.

  Search also requires an Adobe API key:
    1. --api-key <key>  (per-command flag)
    2. AEMDM_API_KEY environment variable

Examples:
  aemdm --bucket delivery-p123-e456.adobeaemcloud.com   Save default bucket
  aemdm asset get urn:aaid:aem:1234                      Print delivery URL
  aemdm asset get urn:aaid:aem:1234 --format webp        Print URL with format
  aemdm asset get urn:aaid:aem:1234 --metadata            Fetch asset metadata
  aemdm token generate --asset-id urn:aaid:aem:1234 --subject-id user123
                                                         Generate a user delivery token
  aemdm search --text "hero banner"                      Search by text
  aemdm search --text "logo" --first-url --format png    Search and get URL`)
    .configureOutput({
      writeOut: (text) => runtime.stdout.write(text),
      writeErr: (text) => runtime.stderr.write(text),
    })
    .exitOverride()
    .hook("preAction", () => {
      runtime.verbose = program.opts().verbose === true;
    });

  configureCommonDeliveryOptions(
    program.command("asset").description("Asset operations"),
  )
    .command("get <assetId>")
    .description("Build a delivery URL, fetch metadata, or download a binary for an asset")
    .option("--bucket <bucket-or-url>", "Bucket host or full bucket URL")
    .option("--binary", "Fetch the binary instead of printing the URL")
    .option("--output <file>", "Output file path for --binary. Use - for stdout")
    .option("--metadata", "Fetch metadata JSON instead of building a URL")
    .option("--auth", "Authenticate with AEMDM_IMS_TOKEN or the saved profile IMS token (default: anonymous)")
    .option("--ims-token <token>", "IMS bearer token to authenticate with (implies --auth)")
    .option("--mime-type <type>", "Asset MIME type (skips metadata lookup for route detection)")
    .option("--token <token>", "Add an existing delivery token to the URL as ?token=sd:<token>")
    .option("--generate-token", "Generate an asset-scoped delivery token (needs --auth or --ims-token) and add it to the URL")
    .option("--subject-id <id>", "Subject (user) ID for --generate-token")
    .option("--username <name>", "Subject username for --generate-token")
    .option("--group <group>", "Subject group for --generate-token; IMS groups as <orgId>:<groupId> (repeatable)", collectValues, [])
    .option("--attribute <key=value>", "Subject ABAC attribute for --generate-token (repeatable)", collectValues, [])
    .option("--valid-for <seconds>", "Token validity in seconds (1-3599, default 300)", numberOption("--valid-for"))
    .action((assetId: string, options: AssetGetOptions, cmd: Command) =>
      handleAssetGet(assetId, { ...cmd.parent!.opts(), ...options }, runtime),
    );

  program
    .command("token")
    .description("Delivery token operations")
    .command("generate")
    .description("Generate a subject token for asset delivery (POST /adobe/assets/token)")
    .option("--bucket <bucket-or-url>", "Bucket host or full bucket URL")
    .option("--ims-token <token>", "IMS bearer token of an AEM administrator")
    .option("--asset-id <id>", "Restrict the token to this asset (repeatable, max 10)", collectValues, [])
    .option("--subject-id <id>", "Subject (user) ID the token is issued for (required)")
    .option("--username <name>", "Subject username")
    .option("--group <group>", "Subject group; IMS groups as <orgId>:<groupId> (repeatable)", collectValues, [])
    .option("--attribute <key=value>", "Subject ABAC attribute (repeatable)", collectValues, [])
    .option("--valid-for <seconds>", "Token validity in seconds (1-3599, default 300)", numberOption("--valid-for"))
    .option("--json", "Print the token and expiry as JSON")
    .action((options: TokenGenerateOptions) => handleTokenGenerate(options, runtime));

  configureCommonDeliveryOptions(
    program.command("search").description("Search assets and optionally resolve the first result"),
  )
    .option("--bucket <bucket-or-url>", "Bucket host or full bucket URL")
    .option("--ims-token <token>", "IMS bearer token")
    .option("--api-key <key>", "Adobe API key")
    .option("--text <query>", "Full-text search query")
    .option("--where <field=value>", "Metadata filter clause", collectValues, [])
    .option("--limit <n>", "Maximum items to fetch", numberOption("--limit"))
    .option("--cursor <cursor>", "Opaque cursor for pagination")
    .option("--field <path>", "Projected field to include in results", collectValues, [])
    .option("--sort <field[:ASC|DESC]>", "Sort rule", collectValues, [])
    .option("--raw-query <json-or-@file>", "Raw JSON search request or @file path")
    .option("--json", "Print the raw search response as JSON")
    .option("--ids-only", "Print one asset ID per line")
    .option("--first-id", "Print the first matching asset ID")
    .option("--first-url", "Print a delivery URL for the first result")
    .option("--first-metadata", "Fetch metadata for the first result")
    .option("--first-binary", "Download the first result binary")
    .option("--output <file>", "Output file path for --first-binary. Use - for stdout")
    .action((options: SearchOptions) => handleSearch(options, runtime));

  return program;
}

function renderSkillText(): string {
  return `aemdm skill

Purpose:
Use aemdm to work with Adobe Dynamic Media with OpenAPI assets from the command line. It can build delivery URLs, fetch metadata, download binaries, and search activated assets.

Core commands:
- aemdm asset get <assetId>
- aemdm token generate
- aemdm search

Bucket configuration (pick one):
- --bucket delivery-p123-e456.adobeaemcloud.com  (per-command flag)
- AEMDM_BUCKET environment variable
- Save a default: aemdm --bucket delivery-p123-e456.adobeaemcloud.com
  This writes to ~/.config/aemdm/config.json by default and is used when no flag or env var is set.
  AEMDM_CONFIG_PATH or XDG_CONFIG_HOME can override the config location.

Authentication:
- asset get is anonymous by default. It only sends an IMS token with --auth
  (uses AEMDM_IMS_TOKEN or the saved profile token) or --ims-token <token>.
- Public asset URLs and basic metadata (HEAD-based) require no authentication.
- Full metadata, token generation, and search need an IMS token (pick one):
  1. --ims-token <token>  (per-command flag)
  2. AEMDM_IMS_TOKEN environment variable
  3. Save a default: aemdm --ims-token <token>
     This writes the token to the profile config file for reuse.
- Restricted binary delivery needs either an authorized IMS token or a delivery token.
  Use --auth / --ims-token for the IMS token, or --token for a delivery token.
- Both bucket and token can be saved together: aemdm --bucket <host> --ims-token <token>
- Search uses the default API key asset_search_service; override it with --api-key <key>
  or AEMDM_API_KEY if needed.

URL format:
- Images: https://<bucket>/adobe/assets/<assetId>/as/<seoName>.<format>
- Documents/video: https://<bucket>/adobe/assets/<assetId>/original/as/<seoName>
- Default seo-name is "asset", default format is "png".
- Use --format to override (gif, png, jpg, jpeg, webp, avif).
- Use --seo-name to set a custom SEO-friendly name segment.

Route detection:
- When printing a URL with no format, original route, or MIME type, --auth or --ims-token
  auto-detects the MIME type via metadata. Unauthenticated URL requests need --format,
  --original, or --mime-type.
- For --binary, specify --format, --original, or --mime-type to choose the route;
  without them the CLI uses the image route with the default PNG format.
- Images use /as/<seoName>.<format>; documents/video use /original/as/<seoName>.
- Use --mime-type <type> to skip the metadata lookup when you already know the type
  (e.g. from a prior search result's dc:format field).
- search --first-url auto-detects using the dc:format from the search hit (no extra call).

Important defaults:
- asset get prints a delivery URL by default.
- asset get --metadata prints full JSON metadata when authenticated, or basic public JSON metadata when no token is supplied.
- asset get --binary downloads the asset and requires --output.
- search --first-id prints one asset ID for piping.
- search --ids-only prints one asset ID per line.
- search --json prints the raw search response.

Asset URL examples:
- aemdm asset get urn:aaid:aem:1234 --bucket delivery-p123-e456.adobeaemcloud.com --format png
- aemdm asset get urn:aaid:aem:1234 --format webp --size 1200x800 --quality 75
- aemdm asset get urn:aaid:aem:1234 --original --binary --output ./asset.bin
- aemdm asset get urn:aaid:aem:1234 --metadata
- aemdm asset get urn:aaid:aem:1234 --metadata --ims-token <token>
- aemdm asset get urn:aaid:aem:1234 --mime-type application/pdf

Delivery tokens (for restricted assets, on behalf of a user):
- aemdm token generate --asset-id urn:aaid:aem:1234 --subject-id user123 --group 0123456789ABCDEF@AdobeOrg:123456
- aemdm token generate --subject-id user123 --json --valid-for 900   (repository-wide token)
- aemdm asset get urn:aaid:aem:1234 --format webp --auth --generate-token --subject-id user123
- aemdm asset get urn:aaid:aem:1234 --format webp --token <token>
- Token generation needs an IMS token for an AEM administrator.
- --subject-id is required; --group and --attribute key=value can be repeated.
- IMS groups must be written as <orgId>:<groupId>; omit --group for a subject with no groups.
- --asset-id limits token scope (repeatable, max 10); without it, the token is repository-wide.
  asset get --generate-token always scopes the token to that asset.
- --valid-for is 1-3599 seconds (default 300). The token is added to the URL as
  ?token=sd:<token> (URL-encoded). Anyone holding the URL can use it until it expires;
  keep its validity short and do not log it. CLI error messages redact the URL token.
- --token and --generate-token cannot be combined with each other or with --metadata.

Search examples:
- aemdm search --text "hero banner"
- aemdm search --text "hero images" --json
- aemdm search --where x:y=z
- aemdm search --where repositoryMetadata.dc:format=image/jpeg,image/png
- aemdm search --first-id --where x:y=z
- aemdm search --ids-only --text "homepage"
- aemdm search --json --text "homepage"
- aemdm search --text "homepage" --first-url --format webp --width 800
- aemdm search --text "homepage" --first-metadata
- aemdm search --text "homepage" --first-binary --output ./first.bin

Search syntax guardrails:
- For full-text search, always use --text "<words>".
- There is no --query flag on aemdm search.
- Do not invent alternate flags like --query, -q, or a positional search string.
- The search inputs are: --text, --where, and --raw-query.
- If you are unsure which flags are valid, run aemdm search --help before guessing.
- Good example: aemdm search --text "hero images" --json
- Good example: aemdm search --text "hero" --first-url --format webp

Filter DSL:
- --where x:y=z maps to assetMetadata.x:y = ["z"]
- --where repositoryMetadata.dc:format=image/jpeg,image/png maps to an exact-match term filter with multiple values

Raw query escape hatch:
- aemdm search --raw-query '{"query":[{"match":{"text":"homepage","mode":"FULLTEXT"}}]}'
- aemdm search --raw-query @./query.json

LLM usage guidance:
- Use asset get when you already know the asset ID.
- Use search when you need to discover an asset by metadata or text.
- For discovery from natural language, start with search --text, not a made-up flag.
- Prefer --first-id or --ids-only when another CLI call needs asset IDs.
- Prefer --first-url when the user wants a delivery URL from a search result.
  --first-url uses the dc:format from the search hit to pick the correct route automatically.
- Prefer --first-metadata when the user wants the resolved asset metadata after search.
- Prefer --first-binary with --output when the user wants the downloaded file.
- When piping search results to asset get, pass --mime-type with the dc:format from the
  search result to avoid an extra metadata call and ensure the correct route.
  Example: aemdm asset get <id> --mime-type application/pdf
`;
}

function parseStandaloneConfig(argv: string[]): { bucket?: string; imsToken?: string } | undefined {
  const config: { bucket?: string; imsToken?: string } = {};
  const args = [...argv];

  while (args.length > 0) {
    const arg = args.shift()!;

    if (arg.startsWith("--bucket=")) {
      config.bucket = arg.slice("--bucket=".length);
    } else if (arg === "--bucket" && args.length > 0) {
      config.bucket = args.shift()!;
    } else if (arg.startsWith("--ims-token=")) {
      config.imsToken = arg.slice("--ims-token=".length);
    } else if (arg === "--ims-token" && args.length > 0) {
      config.imsToken = args.shift()!;
    } else {
      return undefined;
    }
  }

  if (!config.bucket && !config.imsToken) {
    return undefined;
  }

  return config;
}

function toCliError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }

  if (error instanceof CommanderError) {
    if (
      Number(error.exitCode) === 0 ||
      error.code === "commander.help" ||
      error.code === "commander.helpDisplayed" ||
      error.code === "commander.version" ||
      error.code === "commander.versionDisplayed"
    ) {
      return new CliError("", 0);
    }

    return new CliError(error.message, Number(error.exitCode) || 1);
  }

  if (error instanceof Error) {
    return new CliError(error.message);
  }

  return new CliError(String(error));
}

export async function runCli(
  argv: string[],
  runtimeOverrides: Partial<Runtime> = {},
): Promise<number> {
  const runtime: Runtime = {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    fetchImpl: fetch,
    verbose: false,
    ...runtimeOverrides,
  };

  try {
    const standaloneConfig = parseStandaloneConfig(argv);
    if (standaloneConfig !== undefined) {
      const existing = await readProfileConfig(runtime.env);
      const merged = { ...existing };
      if (standaloneConfig.bucket) {
        merged.bucket = normalizeBucket(standaloneConfig.bucket);
      }
      if (standaloneConfig.imsToken) {
        merged.imsToken = standaloneConfig.imsToken;
      }
      const configPath = await writeProfileConfig(runtime.env, merged);
      if (merged.bucket) writeLine(runtime.stdout, `Saved bucket: ${merged.bucket}`);
      if (standaloneConfig.imsToken) writeLine(runtime.stdout, `Saved IMS token to profile config`);
      writeLine(runtime.stdout, `Config file: ${configPath}`);
      return 0;
    }

    if (argv.includes("--skill")) {
      writeLine(runtime.stdout, renderSkillText().trimEnd());
      return 0;
    }

    const program = buildProgram(runtime);
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (error) {
    const cliError = toCliError(error);
    if (cliError.message) {
      writeLine(runtime.stderr, cliError.message);
    }
    return cliError.exitCode;
  }
}

const executedDirectly =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (executedDirectly) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
