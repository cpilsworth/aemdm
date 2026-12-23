import { CliError, requestJson } from "./client.js";

export type SubjectAttributes = {
  id: string;
  username?: string;
  groups?: string[];
  additionalAttributes?: Record<string, string>;
};

export type TokenRequest = {
  assetIds?: string[];
  subjectAttributes?: SubjectAttributes;
  validFor?: number;
};

// The spec documents `expires`; the live service returns `expiryTime`.
export type TokenResponse = {
  token: string;
  expires?: string;
  expiryTime?: string;
};

export function tokenExpiry(response: TokenResponse): string | undefined {
  return response.expiryTime ?? response.expires;
}

export type TokenOptions = {
  assetIds?: string[];
  subjectId?: string;
  username?: string;
  groups?: string[];
  attributes?: string[];
  validFor?: number;
};

export function parseAttributes(values: string[] = []): Record<string, string> | undefined {
  if (values.length === 0) {
    return undefined;
  }

  const result: Record<string, string> = {};
  for (const value of values) {
    const index = value.indexOf("=");
    if (index <= 0) {
      throw new CliError(`Invalid --attribute value "${value}". Use key=value.`);
    }
    result[value.slice(0, index).trim()] = value.slice(index + 1);
  }
  return result;
}

export function buildTokenRequest(options: TokenOptions): TokenRequest {
  const body: TokenRequest = {};
  const assetIds = [...new Set(options.assetIds ?? [])];

  if (assetIds.length > 10) {
    throw new CliError("A token can be restricted to at most 10 asset IDs.");
  }
  if (assetIds.length > 0) {
    body.assetIds = assetIds;
  }

  const groups = options.groups ?? [];
  const additionalAttributes = parseAttributes(options.attributes);
  const hasSubjectDetails = options.username !== undefined || groups.length > 0 || additionalAttributes !== undefined;

  // The spec marks subjectAttributes optional, but the live service rejects
  // requests without it ("Field 'subjectAttributes' must not be null").
  if (options.subjectId === undefined) {
    throw new CliError(hasSubjectDetails
      ? "--subject-id is required when providing --username, --group, or --attribute."
      : "--subject-id is required: the token service needs the subject (user) the token is issued for.");
  }

  if (options.subjectId !== undefined) {
    body.subjectAttributes = {
      id: options.subjectId,
      ...(options.username !== undefined ? { username: options.username } : {}),
      // Always sent: delivery refuses a token issued without a groups array,
      // even for public assets.
      groups,
      ...(additionalAttributes ? { additionalAttributes } : {}),
    };
  }

  if (options.validFor !== undefined) {
    if (!Number.isInteger(options.validFor) || options.validFor < 1 || options.validFor >= 3600) {
      throw new CliError("--valid-for must be an integer between 1 and 3599 seconds.");
    }
    body.validFor = options.validFor;
  }

  return body;
}

export function buildTokenUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/token`;
}

export async function generateToken(
  baseUrl: string,
  imsToken: string,
  body: TokenRequest,
  fetchImpl?: typeof fetch,
): Promise<TokenResponse> {
  return requestJson<TokenResponse>(buildTokenUrl(baseUrl), {
    method: "POST",
    imsToken,
    jsonBody: body,
    fetchImpl,
  });
}

// ABAC rules match IMS groups as `<IMS org ID>:<group ID>`, so a bare numeric
// ID matches nothing. Custom identity provider groups may take any form.
export function bareImsGroupIds(groups: string[] = []): string[] {
  return groups.filter((group) => /^\d+$/.test(group));
}
