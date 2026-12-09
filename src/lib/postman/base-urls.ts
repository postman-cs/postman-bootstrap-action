import {
  EMULATOR_PROFILE_ENV,
  EMULATOR_PROFILE_NAME,
  applyEmulatorEndpointOverrides,
  parsePostmanRegion,
  parsePostmanStack,
  resolvePostmanCliInstallUrl,
  resolvePostmanEndpoints,
  type EndpointEnvironment,
  type PostmanRegion,
  type PostmanStack
} from '@postman-cs/automation-core';

export {
  EMULATOR_PROFILE_ENV,
  EMULATOR_PROFILE_NAME,
  parsePostmanRegion,
  parsePostmanStack,
  resolvePostmanCliInstallUrl
};
export type { EndpointEnvironment, PostmanRegion, PostmanStack };

export interface PostmanEndpointProfile {
  apiBaseUrl: string;
  bifrostBaseUrl: string;
  appVersionBaseUrl: string;
  fallbackBaseUrl: string;
  cliInstallUrl: string;
  cliWindowsInstallUrl: string;
  gatewayBaseUrl: string;
  iapubBaseUrl: string;
  webBaseUrl: string;
}

function projectEndpointProfile(
  stack: PostmanStack,
  region: PostmanRegion = 'us'
): PostmanEndpointProfile {
  const endpoints = resolvePostmanEndpoints(stack, region);
  return {
    apiBaseUrl: endpoints.apiBaseUrl,
    bifrostBaseUrl: endpoints.bifrostBaseUrl,
    appVersionBaseUrl: endpoints.appVersionBaseUrl,
    fallbackBaseUrl: endpoints.fallbackBaseUrl,
    cliInstallUrl: endpoints.cliInstallUrl,
    cliWindowsInstallUrl: endpoints.cliWindowsInstallUrl,
    gatewayBaseUrl: endpoints.gatewayBaseUrl,
    iapubBaseUrl: endpoints.iapubBaseUrl,
    webBaseUrl: endpoints.webBaseUrl
  };
}

export const POSTMAN_ENDPOINT_PROFILES: Record<PostmanStack, PostmanEndpointProfile> = {
  prod: projectEndpointProfile('prod', 'us'),
  beta: projectEndpointProfile('beta', 'us')
};

export const ENDPOINT_OVERRIDE_ENV = {
  apiBaseUrl: 'POSTMAN_TEST_API_BASE_URL',
  bifrostBaseUrl: 'POSTMAN_TEST_BIFROST_BASE_URL',
  gatewayBaseUrl: 'POSTMAN_TEST_GATEWAY_BASE_URL',
  iapubBaseUrl: 'POSTMAN_TEST_IAPUB_BASE_URL',
  appVersionBaseUrl: 'POSTMAN_TEST_APP_VERSION_BASE_URL'
} as const;

export function resolvePostmanEndpointProfile(
  stack: PostmanStack,
  region: PostmanRegion = 'us',
  env: EndpointEnvironment = process.env
): PostmanEndpointProfile {
  const live = projectEndpointProfile(stack, region);
  return applyEmulatorEndpointOverrides(live, ENDPOINT_OVERRIDE_ENV, env, {
    aliases: { fallbackBaseUrl: 'bifrostBaseUrl' }
  });
}
