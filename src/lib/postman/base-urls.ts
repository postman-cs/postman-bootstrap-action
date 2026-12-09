export type PostmanStack = 'prod' | 'beta';
export type PostmanRegion = 'us' | 'eu';

export interface PostmanEndpointProfile {
  apiBaseUrl: string;
  bifrostBaseUrl: string;
  appVersionBaseUrl: string;
  /** App `/_api` alias of the Bifrost proxy: cold serial fallback when the
   * primary Bifrost edge fails transiently. Same envelope, same auth. */
  fallbackBaseUrl: string;
  cliInstallUrl: string;
  cliWindowsInstallUrl: string;
  gatewayBaseUrl: string;
  iapubBaseUrl: string;
}

export const POSTMAN_ENDPOINT_PROFILES: Record<PostmanStack, PostmanEndpointProfile> = {
  prod: {
    apiBaseUrl: 'https://api.getpostman.com',
    bifrostBaseUrl: 'https://bifrost-premium-https-v4.gw.postman.com',
    appVersionBaseUrl: 'https://dl.pstmn.io',
    fallbackBaseUrl: 'https://go.postman.co/_api',
    cliInstallUrl: 'https://dl-cli.pstmn.io/install/unix.sh',
    cliWindowsInstallUrl: 'https://dl-cli.pstmn.io/install/win64.ps1',
    gatewayBaseUrl: 'https://gateway.postman.com',
    iapubBaseUrl: 'https://iapub.postman.co'
  },
  beta: {
    apiBaseUrl: 'https://api.getpostman-beta.com',
    bifrostBaseUrl: 'https://bifrost-https-v4.gw.postman-beta.com',
    appVersionBaseUrl: 'https://dl.pstmn.io',
    fallbackBaseUrl: 'https://go.postman-beta.co/_api',
    cliInstallUrl: 'https://dl-cli.pstmn-beta.io/install/unix.sh',
    cliWindowsInstallUrl: 'https://dl-cli.pstmn-beta.io/install/win64.ps1',
    gatewayBaseUrl: 'https://gateway.postman-beta.com',
    iapubBaseUrl: 'https://iapub.postman.co'
  }
};

/**
 * EU data-residency stack. EU is a separate identity and gateway stack: a token
 * minted on api.eu.postman.com is only valid on these hosts and is rejected
 * (iapub 401, Bifrost 403) by the US ones. Applied on top of the prod profile
 * when postman-region=eu.
 */
const EU_PROD_ENDPOINTS: Partial<PostmanEndpointProfile> = {
  apiBaseUrl: 'https://api.eu.postman.com',
  bifrostBaseUrl: 'https://bifrost-premium-https.gw.eu.postman.com',
  fallbackBaseUrl: 'https://go.eu.postman.co/_api',
  gatewayBaseUrl: 'https://gateway.eu.postman.com',
  iapubBaseUrl: 'https://iapub.eu.postman.co'
};

export const EMULATOR_PROFILE_ENV = 'POSTMAN_TEST_EMULATOR_PROFILE';
export const EMULATOR_PROFILE_NAME = 'emulator';
export const ENDPOINT_OVERRIDE_ENV = {
  apiBaseUrl: 'POSTMAN_TEST_API_BASE_URL',
  bifrostBaseUrl: 'POSTMAN_TEST_BIFROST_BASE_URL',
  gatewayBaseUrl: 'POSTMAN_TEST_GATEWAY_BASE_URL',
  iapubBaseUrl: 'POSTMAN_TEST_IAPUB_BASE_URL',
  appVersionBaseUrl: 'POSTMAN_TEST_APP_VERSION_BASE_URL'
} as const;

export type EndpointEnvironment = Record<string, string | undefined>;

const OVERRIDE_FIELDS = Object.keys(ENDPOINT_OVERRIDE_ENV) as Array<
  keyof typeof ENDPOINT_OVERRIDE_ENV
>;

function readEndpointEnv(env: EndpointEnvironment, name: string): string {
  return String(env[name] ?? '').trim();
}

function normalizeEndpointOverride(envName: string, raw: string): string {
  const invalid = (reason: string): Error =>
    new Error(`ENDPOINT_PROFILE_OVERRIDE_INVALID: ${envName} ${reason}`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid('must be an absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid(`must use http or https, got "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw invalid('must not embed credentials');
  }
  if (parsed.search || parsed.hash) {
    throw invalid('must not carry a query string or fragment');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  const loopback =
    hostname === 'localhost' ||
    hostname === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname);
  if (!loopback) {
    throw invalid('must use a loopback host (localhost, 127.0.0.0/8, or ::1)');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

function assertNoUnarmedOverrides(env: EndpointEnvironment): void {
  const set = OVERRIDE_FIELDS.map((field) => ENDPOINT_OVERRIDE_ENV[field]).filter((name) =>
    Object.hasOwn(env, name)
  );
  if (set.length > 0) {
    throw new Error(
      `ENDPOINT_PROFILE_NOT_ARMED: ${set.join(', ')} set without ` +
        `${EMULATOR_PROFILE_ENV}=${EMULATOR_PROFILE_NAME}; endpoint overrides are ignored ` +
        'unless the emulator profile is armed, so this would have hit live hosts.'
    );
  }
}

export function resolvePostmanCliInstallUrl(
  profile: PostmanEndpointProfile,
  platform: NodeJS.Platform = process.platform
): string {
  return platform === 'win32' ? profile.cliWindowsInstallUrl : profile.cliInstallUrl;
}

export function parsePostmanRegion(value: string | undefined): PostmanRegion {
  const normalized = String(value || 'us').trim().toLowerCase();
  if (normalized === 'us' || normalized === 'eu') {
    return normalized;
  }
  throw new Error(`Unsupported postman-region "${value}". Supported values: us, eu`);
}

export function parsePostmanStack(value: string | undefined): PostmanStack {
  const normalized = String(value || 'prod').trim().toLowerCase();
  if (normalized === 'prod' || normalized === 'beta') {
    return normalized;
  }
  throw new Error(`Unsupported postman-stack "${value}". Supported values: prod, beta`);
}

export function resolvePostmanEndpointProfile(
  stack: PostmanStack,
  region: PostmanRegion = 'us',
  env: EndpointEnvironment = process.env
): PostmanEndpointProfile {
  if (stack === 'beta' && region !== 'us') {
    throw new Error('postman-region=eu is only supported with postman-stack=prod');
  }
  const profile =
    region === 'eu'
      ? { ...POSTMAN_ENDPOINT_PROFILES[stack], ...EU_PROD_ENDPOINTS }
      : POSTMAN_ENDPOINT_PROFILES[stack];
  const profileName = readEndpointEnv(env, EMULATOR_PROFILE_ENV);
  if (!profileName) {
    assertNoUnarmedOverrides(env);
    return profile;
  }
  if (profileName !== EMULATOR_PROFILE_NAME) {
    throw new Error(
      `ENDPOINT_PROFILE_UNKNOWN: ${EMULATOR_PROFILE_ENV}="${profileName}"; ` +
        `supported values: ${EMULATOR_PROFILE_NAME}`
    );
  }

  const resolved = {} as Record<keyof typeof ENDPOINT_OVERRIDE_ENV, string>;
  for (const field of OVERRIDE_FIELDS) {
    const envName = ENDPOINT_OVERRIDE_ENV[field];
    const raw = readEndpointEnv(env, envName);
    if (!raw) {
      throw new Error(
        `ENDPOINT_PROFILE_OVERRIDE_MISSING: ${envName} is required when ` +
          `${EMULATOR_PROFILE_ENV}=${EMULATOR_PROFILE_NAME}; the emulator profile never ` +
          'falls back to a live host.'
      );
    }
    resolved[field] = normalizeEndpointOverride(envName, raw);
  }

  return {
    ...profile,
    ...resolved,
    fallbackBaseUrl: resolved.bifrostBaseUrl
  };
}
