import { POSTMAN_ENDPOINTS } from '@postman-cs/automation-core';

const FLOOR_VERSION = '12.0.0';
const DEFAULT_VERSION_BASE_URL = POSTMAN_ENDPOINTS.prod.us.appVersionBaseUrl;
const VERSION_PATH = '/update/status?currentVersion=12.0.0&platform=osx_arm64';
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface PostmanAppVersionProviderOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface AppVersionProvider {
  resolve(): Promise<string | undefined>;
}

export class PostmanAppVersionProvider implements AppVersionProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly versionUrl: string;
  private resolved?: Promise<string | undefined>;

  constructor(options: PostmanAppVersionProviderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 2000;
    this.versionUrl = `${String(options.baseUrl ?? DEFAULT_VERSION_BASE_URL).replace(/\/+$/, '')}${VERSION_PATH}`;
  }

  resolve(): Promise<string | undefined> {
    if (process.env.POSTMAN_GATEWAY_APP_VERSION === 'off') return Promise.resolve(undefined);
    this.resolved ??= this.lookup();
    return this.resolved;
  }

  private async lookup(): Promise<string> {
    try {
      const response = await this.fetchImpl(this.versionUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(this.requestTimeoutMs)
      });
      if (!response.ok) return FLOOR_VERSION;
      const payload = await response.json() as { version?: unknown };
      const version = typeof payload.version === 'string' ? payload.version.trim() : '';
      return VERSION_PATTERN.test(version) ? version : FLOOR_VERSION;
    } catch {
      return FLOOR_VERSION;
    }
  }
}

export const postmanAppVersionProvider = new PostmanAppVersionProvider();
