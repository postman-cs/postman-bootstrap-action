import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HttpError } from '@postman-cs/automation-core';
import {
  readResourcesState,
  writeResourcesState
} from '../src/lib/postman/additional-collections.js';
import {
  applyOas30TypeNullLintCompatibility,
  normalizeSpecDocument,
  readActionInputs,
  runAction,
  runBootstrap,
  runGatedValidation,
  type CoreLike,
  type ExecLike,
  type IOLike,
  type ResolvedInputs
} from '../src/index.js';
import {
  createDefinitionBundle,
  createDefinitionFile
} from '../src/lib/spec/definition-bundle.js';
import { definitionBundleToSnapshot } from '../src/lib/postman/spec-file-reconcile.js';
import { SquadDiscoveryUnavailableError } from '../src/lib/postman/postman-gateway-assets-client.js';
import { computePayloadDigest } from '../src/lib/spec/local-openapi-collection-generation.js';
import { createHash as createNodeHash } from 'node:crypto';

const VALID_SPEC_31 = `{
  "openapi": "3.1.0",
  "info": {
    "title": "Test API",
    "version": "1.0.0"
  },
  "paths": {
    "/payments": {
      "get": {
        "summary": "GET /payments",
        "responses": {
          "200": {
            "description": "OK",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object"
                }
              }
            }
          }
        }
      }
    }
  }
}
`;


// Previous Spec Hub content that differs from the incoming spec so update +
// rollback paths actually execute (identical content triggers the P3.5
// content-hash no-op skip and never calls updateSpec).
const PREVIOUS_SPEC_31 = `{
  "openapi": "3.1.0",
  "info": {
    "title": "Previous Test API",
    "version": "0.9.0"
  },
  "paths": {
    "/payments": {
      "get": {
        "summary": "GET /payments",
        "responses": {
          "200": {
            "description": "OK",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object"
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const COLLECTION_SCHEMA =
  'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

function createCoreStub(values: Record<string, string> = {}) {
  const outputs: Record<string, string> = {};
  const secrets: string[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const errors: string[] = [];

  const core: CoreLike = {
    error: (message: string) => {
      errors.push(message);
    },
    getInput: (name: string, options?: { required?: boolean }) => {
      const value = values[name] ?? '';
      if (options?.required && !value) {
        throw new Error(`Input required and not supplied: ${name}`);
      }
      return value;
    },
    group: async <T>(_name: string, fn: () => Promise<T>): Promise<T> => fn(),
    info: (message: string) => {
      infos.push(message);
    },
    setFailed: vi.fn(),
    setOutput: (name: string, value: string) => {
      outputs[name] = value;
    },
    setSecret: (secret: string) => {
      secrets.push(secret);
    },
    warning: (message: string) => {
      warnings.push(message);
    }
  };

  return {
    core,
    errors,
    infos,
    outputs,
    secrets,
    warnings
  };
}

function createInputs(overrides: Partial<ResolvedInputs> = {}): ResolvedInputs {
  return {
    projectName: 'core-payments',
    onboardingScope: 'full',
    syncExamples: true,
    collectionSyncMode: 'refresh',
    specSyncMode: 'update',
    releaseLabel: undefined,
    domain: 'core-banking',
    domainCode: 'AF',
    requesterEmail: 'owner@example.com',
    workspaceAdminUserIds: '101,102',
    repoUrl: 'https://github.com/postman-cs/bootstrap-action-test',
    specUrl: 'https://example.test/openapi.yaml',
    specFilesJson: '',
    protocol: 'auto',
    openapiVersion: '',
    breakingChangeMode: 'off',
    breakingBaselineSpecPath: undefined,
    breakingRulesPath: 'changes-rules.yaml',
    breakingTargetRef: undefined,
    breakingSummaryPath: undefined,
    breakingLogPath: undefined,
    governanceMappingJson: '{"core-banking":"Core Banking"}',
    postmanApiKey: 'pmak-test',
    postmanAccessToken: 'postman-access-token',
    credentialPreflight: 'warn',
    branchStrategy: 'legacy',
    integrationBackend: 'bifrost',
    folderStrategy: 'Paths',
    nestedFolderHierarchy: false,
    requestNameSource: 'Fallback',
    secretsResolverProvider: 'none',
    postmanRegion: 'us',
    postmanStack: 'prod',
    postmanApiBase: 'https://api.getpostman.com',
    postmanBifrostBase: 'https://bifrost-premium-https-v4.gw.postman.com',
    postmanFallbackBase: 'https://go.postman.co/_api',
    postmanGatewayBase: 'https://gateway.postman.com',
    postmanIapubBase: 'https://iapub.postman.co',
    githubRefName: undefined,
    githubHeadRef: undefined,
    githubRef: undefined,
    githubSha: undefined,
    ...overrides
  };
}

function createExecStub(stdout = '{"violations":[]}'): ExecLike {
  return {
    exec: vi.fn().mockResolvedValue(0),
    getExecOutput: vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout,
      stderr: ''
    })
  };
}

function createIoStub(): IOLike {
  return {
    which: vi.fn().mockResolvedValue('/usr/local/bin/postman')
  };
}

function createGeneratedContractCollection() {
  return {
    info: { name: '[Contract] core-payments' },
    item: [
      {
        name: 'GET /payments',
        request: {
          method: 'GET',
          url: { path: ['payments'] }
        }
      }
    ]
  };
}

function createCuratedCollection(name: string) {
  return {
    info: {
      name,
      schema: COLLECTION_SCHEMA
    },
    item: [
      {
        name: 'GET /curated',
        request: {
          method: 'GET',
          url: 'https://example.test/curated'
        }
      }
    ]
  };
}

function trackedCollection(collection: unknown, collectionUid: string): Record<string, unknown> {
  const tracked = structuredClone(collection as Record<string, unknown>);
  const info = tracked.info && typeof tracked.info === 'object' && !Array.isArray(tracked.info)
    ? tracked.info as Record<string, unknown>
    : {};
  info._postman_id = collectionUid;
  tracked.info = info;
  return tracked;
}

function createDefaultImportV2Collection(collections = new Map<string, Record<string, unknown>>()) {
  return vi.fn().mockImplementation(async (_workspaceId: string, collection: unknown, finalName?: string) => {
    const info = (collection as { info?: { name?: string } } | null)?.info;
    const name = String(finalName || info?.name || '');
    const id = name.includes('[Contract]')
      ? 'col-contract-generated'
      : name.includes('[Smoke]')
        ? 'col-smoke-generated'
        : 'col-baseline-generated';
    collections.set(id, trackedCollection(collection, id));
    return {
      collectionId: id,
      journaledRootIds: [id],
      deleteVerifiedCleanup: vi.fn().mockResolvedValue(undefined)
    };
  });
}
function createDefaultExportV2Collection(collections = new Map<string, Record<string, unknown>>()) {
  return vi.fn().mockImplementation(async (collectionUid: string) => collections.get(collectionUid) ?? ({
    info: {
      _postman_id: collectionUid,
      name: collectionUid,
      schema: COLLECTION_SCHEMA
    },
    item: []
  }));
}

function withContractHelpers<T extends Record<string, unknown>>(postman: T): T {
  const existingGetCollection = postman.getCollection as ((uid: string) => Promise<unknown>) | undefined;
  const existingGenerateCollection = postman.generateCollection as ((...args: unknown[]) => Promise<string>) | undefined;
  const generatedIds = new Set<string>();
  const getCollection = vi.fn(async (uid: string) => {
    if (uid.toLowerCase().includes('contract')) return createGeneratedContractCollection();
    if (existingGetCollection) return existingGetCollection(uid);
    return createGeneratedContractCollection();
  });
  const generateCollection = existingGenerateCollection
    ? vi.fn(async (...args: unknown[]) => {
      const id = await existingGenerateCollection(...args);
      if (!generatedIds.has(id)) {
        generatedIds.add(id);
        return id;
      }
      const prefix = String(args[2] || 'collection').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
      const uniqueId = `${id}-${prefix}`;
      generatedIds.add(uniqueId);
      return uniqueId;
    })
    : undefined;
  const collections = new Map<string, Record<string, unknown>>();
  const baseImport = (postman.importV2Collection as ((workspaceId: string, collection: unknown, finalName?: string) => Promise<{ collectionId: string }>) | undefined)
    ?? createDefaultImportV2Collection();
  const baseDeepUpdate = (postman.deepUpdateV2Collection as ((collectionUid: string, collection: unknown, digest: string) => Promise<string>) | undefined)
    ?? (async (collectionUid: string) => collectionUid);
  const statefulImport = vi.fn(async (workspaceId: string, collection: unknown, finalName?: string) => {
    const result = await baseImport(workspaceId, collection, finalName);
    collections.set(result.collectionId, trackedCollection(collection, result.collectionId));
    return result;
  });
  const statefulDeepUpdate = vi.fn(async (collectionUid: string, collection: unknown, digest: string) => {
    const result = await baseDeepUpdate(collectionUid, collection, digest);
    collections.set(collectionUid, trackedCollection(collection, collectionUid));
    return result;
  });
  const defaults = {
    deleteVerifiedRunOwnedCollections: vi.fn().mockResolvedValue(undefined),
    deepUpdateV2Collection: statefulDeepUpdate,
    importV2Collection: statefulImport,
    exportV2Collection: createDefaultExportV2Collection(collections)
  };
  return {
    deleteSpec: vi.fn().mockResolvedValue(undefined),
    getSpecBundle: vi.fn(),
    reconcileSpecBundle: vi.fn(),
    restoreSpecBundle: vi.fn(),
    uploadSpecBundle: vi.fn(),
    ...defaults,
    ...postman,
    ...(generateCollection ? { generateCollection } : {}),
    importV2Collection: defaults.importV2Collection,
    deepUpdateV2Collection: defaults.deepUpdateV2Collection,
    exportV2Collection: postman.exportV2Collection ?? defaults.exportV2Collection,
    deleteVerifiedRunOwnedCollections:
      postman.deleteVerifiedRunOwnedCollections ?? defaults.deleteVerifiedRunOwnedCollections,
    getCollection,
    updateCollection: postman.updateCollection ?? vi.fn().mockResolvedValue(undefined)
  };
}

function createRollbackPostman(overrides: Record<string, unknown> = {}) {
  const collections = new Map<string, Record<string, unknown>>();
  const baseImport = (overrides.importV2Collection as ((workspaceId: string, collection: unknown, finalName?: string) => Promise<{ collectionId: string }>) | undefined)
    ?? createDefaultImportV2Collection();
  const baseDeepUpdate = (overrides.deepUpdateV2Collection as ((collectionUid: string, collection: unknown, digest: string) => Promise<string>) | undefined)
    ?? (async (collectionUid: string) => collectionUid);
  const overrideExport = overrides.exportV2Collection as
    | ((collectionUid: string) => Promise<Record<string, unknown>>)
    | undefined;
  const postman = {
    addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
    createCollection: vi.fn().mockResolvedValue('col-created'),
    createWorkspace: vi.fn(),
    deleteCollection: vi.fn().mockResolvedValue(undefined),
    deleteVerifiedRunOwnedCollections: vi.fn().mockResolvedValue(undefined),
    deleteSpec: vi.fn().mockResolvedValue(undefined),
    findWorkspacesByName: vi.fn().mockResolvedValue([]),
    generateCollection: vi
      .fn()
      .mockImplementation(async (_specId: string, _projectName: string, prefix: string) => {
        if (prefix === '') return 'col-baseline-generated';
        if (prefix === '[Smoke]') return 'col-smoke-generated';
        return 'col-contract-generated';
      }),
    getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
    getCollection: vi.fn().mockResolvedValue(createGeneratedContractCollection()),
    getSpecBundle: vi.fn(),
    getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31),
    getTeams: vi.fn().mockResolvedValue([]),
    getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
    getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
    injectContractTests: vi.fn().mockResolvedValue([]),
    injectTests: vi.fn().mockResolvedValue(undefined),
    inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
    reconcileSpecBundle: vi.fn(),
    restoreSpecBundle: vi.fn(),
    tagCollection: vi.fn().mockResolvedValue(undefined),
    updateCollection: vi.fn().mockResolvedValue(undefined),
    updateSpec: vi.fn().mockResolvedValue(undefined),
    uploadSpec: vi.fn(),
    uploadSpecBundle: vi.fn(),
    ...overrides
  };
  return {
    ...postman,
    importV2Collection: vi.fn(async (workspaceId: string, collection: unknown, finalName?: string) => {
      const result = await baseImport(workspaceId, collection, finalName);
      collections.set(result.collectionId, trackedCollection(collection, result.collectionId));
      return result;
    }),
    deepUpdateV2Collection: vi.fn(async (collectionUid: string, collection: unknown, digest: string) => {
      const result = await baseDeepUpdate(collectionUid, collection, digest);
      collections.set(collectionUid, trackedCollection(collection, collectionUid));
      return result;
    }),
    exportV2Collection: overrideExport ?? createDefaultExportV2Collection(collections)
  };
}

function createRollbackIntegration(overrides: Record<string, unknown> = {}) {
  let lastLinked: Array<{
    collectionId: string;
    options?: Record<string, unknown>;
    syncOptions?: { syncExamples: boolean };
  }> = [];
  const linkCollectionsToSpecification = vi
    .fn()
    .mockImplementation(async (_specId: string, collections: typeof lastLinked) => {
      lastLinked = collections.map((entry) => ({ ...entry }));
      return { lockedRetries: 0 };
    });
  const listSpecificationCollectionRelations = vi.fn().mockImplementation(async () =>
    lastLinked.map((entry) => ({
      collectionId: entry.collectionId,
      state: 'in-sync',
      ...(entry.options ? { options: entry.options } : {}),
      ...(entry.syncOptions ? { syncOptions: entry.syncOptions } : {})
    }))
  );
  return {
    assignWorkspaceToGovernanceGroup: vi.fn().mockResolvedValue(undefined),
    configureTeamContext: vi.fn(),
    findWorkspaceForRepo: vi.fn().mockResolvedValue({ state: 'free' }),
    linkCollectionsToSpecification,
    listSpecificationCollectionRelations,
    settleSpecificationCollectionRelations: vi.fn().mockImplementation(
      async (specId: string) => {
        const relations = await listSpecificationCollectionRelations(specId);
        return { relations, attempts: 1 };
      }
    ),
    syncCollection: vi.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

async function runExistingSpecBootstrap(
  postman: ReturnType<typeof createRollbackPostman>,
  options: {
    core?: CoreLike;
    exec?: ExecLike;
    github?: { getRepositoryCustomProperty: (name: string) => Promise<string> };
    inputs?: Partial<ResolvedInputs>;
    internalIntegration?: ReturnType<typeof createRollbackIntegration>;
    resourcesState?: { read: typeof readResourcesState; write: typeof writeResourcesState };
  } = {}
) {
  return await runBootstrap(
    createInputs({
      workspaceId: 'ws-existing',
      specId: 'spec-existing',
      ...options.inputs
    }),
    {
      core: options.core ?? createCoreStub().core,
      exec: options.exec ?? createExecStub(),
      github: options.github,
      internalIntegration: options.internalIntegration,
      io: createIoStub(),
      postman,
      resourcesState: options.resourcesState,
      specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(VALID_SPEC_31, { status: 200 })
      )
    }
  );
}

async function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  const previousWorkspace = process.env.GITHUB_WORKSPACE;
  process.chdir(dir);
  process.env.GITHUB_WORKSPACE = dir;
  try {
    return await fn();
  } finally {
    process.chdir(previous);
    if (previousWorkspace === undefined) {
      delete process.env.GITHUB_WORKSPACE;
    } else {
      process.env.GITHUB_WORKSPACE = previousWorkspace;
    }
  }
}

describe('bootstrap action', () => {
  const packageRoot = process.cwd();

  beforeEach(() => {
    const workspace = process.env.GITHUB_WORKSPACE;
    if (workspace) {
      process.chdir(workspace);
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync('.postman', { recursive: true, force: true });
    rmSync('postman', { recursive: true, force: true });
    process.chdir(packageRoot);
  });

  it('marks secrets as early as input resolution', () => {
    const { core, secrets } = createCoreStub({
      'project-name': 'core-payments',
      'spec-url': 'https://example.test/openapi.yaml',
      'postman-api-key': 'pmak-test',
      'postman-access-token': 'postman-access-token'
    });

    const inputs = readActionInputs(core);

    expect(inputs.postmanApiKey).toBe('pmak-test');
    expect(secrets).toEqual([
      'pmak-test',
      'postman-access-token'
    ]);
  });

  it('marks secrets before rejecting an authored-collections scope without a directory', () => {
    const { core, secrets } = createCoreStub({
      'project-name': 'core-payments', 'spec-url': 'https://example.test/openapi.yaml',
      'postman-api-key': 'pmak-test',
      'onboarding-scope': 'spec-with-additional-collections'
    });

    expect(() => readActionInputs(core)).toThrow(/ADDITIONAL_COLLECTIONS_DIR_REQUIRED/);
    expect(secrets).toEqual(['pmak-test']);
  });

  it('fails the breaking-change check before Postman resource mutations', async () => {
    const { core, outputs } = createCoreStub();
    const postman = createRollbackPostman({
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
      updateSpec: vi.fn().mockResolvedValue(undefined)
    });
    const openApiChanges = vi.fn().mockResolvedValue({
      breakingChanges: 1,
      comparison: 'Spec Hub previous version -> incoming spec',
      exitCode: 1,
      logPath: '/tmp/openapi-changes.log',
      message: '1 breaking change marker detected.',
      mode: 'previous-spec',
      status: 'failed',
      summaryPath: '/tmp/openapi-changes-summary.md'
    });

    await expect(
      runBootstrap(
        createInputs({
          breakingChangeMode: 'previous-spec',
          specId: 'spec-existing',
          workspaceId: undefined
        }),
        {
          core,
          exec: createExecStub(),
          internalIntegration: createRollbackIntegration(),
          io: createIoStub(),
          openApiChanges,
          postman,
          specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
            new Response(VALID_SPEC_31, { status: 200 })
          )
        }
      )
    ).rejects.toThrow(/OpenAPI breaking-change check failed/);

    expect(openApiChanges).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'previous-spec',
        previousSpecContent: expect.stringContaining('"openapi": "3.1.0"')
      }),
      expect.objectContaining({
        exec: expect.any(Object)
      })
    );
    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(outputs['breaking-change-status']).toBe('failed');
    expect(JSON.parse(outputs['breaking-change-summary-json'])).toMatchObject({
      breakingChanges: 1,
      status: 'failed'
    });
  });

  it('accepts spec-path instead of spec-url', () => {
    const { core } = createCoreStub({
      'project-name': 'core-payments',
      'spec-path': 'apis/core-payments/openapi.yaml',
      'postman-api-key': 'pmak-test'
    });

    const inputs = readActionInputs(core);

    expect(inputs.specPath).toBe('apis/core-payments/openapi.yaml');
    expect(inputs.specUrl).toBe('');
  });

  it('requires exactly one of spec-url or spec-path', () => {
    const neither = createCoreStub({
      'project-name': 'core-payments',
      'postman-api-key': 'pmak-test'
    });
    expect(() => readActionInputs(neither.core)).toThrow(/spec-url or spec-path/);

    const both = createCoreStub({
      'project-name': 'core-payments',
      'spec-url': 'https://example.test/openapi.yaml',
      'spec-path': 'apis/core-payments/openapi.yaml',
      'postman-api-key': 'pmak-test'
    });
    expect(() => readActionInputs(both.core)).toThrow(/not both/);
  });

  it('runs the bootstrap flow end to end and emits outputs', async () => {
    const { core, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const order: string[] = [];
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockRejectedValue(new Error('generateCollection unreachable')),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      importV2Collection: vi.fn().mockImplementation(async (_ws: string, _collection: unknown, finalName: string) => {
        order.push(finalName);
        const id = finalName.includes('[Contract]')
          ? 'col-contract'
          : finalName.includes('[Smoke]')
            ? 'col-smoke'
            : 'col-baseline';
        return {
          collectionId: id,
          journaledRootIds: [id],
          deleteVerifiedCleanup: vi.fn().mockResolvedValue(undefined)
        };
      }),
      injectContractTests: vi.fn().mockRejectedValue(new Error('injectContractTests unreachable')),
      injectTests: vi.fn().mockRejectedValue(new Error('injectTests unreachable')),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const internalIntegration = createRollbackIntegration({
      assignWorkspaceToGovernanceGroup: vi.fn().mockResolvedValue(undefined)
    });
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, {
        status: 200
      })
    );

    const result = await runBootstrap(createInputs(), {
      core,
      exec: execStub,
      io: ioStub,
      internalIntegration,
      postman: withContractHelpers(postman),
      specFetcher
    });

    expect(execStub.exec).not.toHaveBeenCalled();
    expect(internalIntegration.assignWorkspaceToGovernanceGroup).toHaveBeenCalledWith(
      'ws-123',
      'core-banking',
      '{"core-banking":"Core Banking"}',
      undefined
    );
    expect(postman.inviteRequesterToWorkspace).toHaveBeenCalledWith(
      'ws-123',
      'owner@example.com'
    );
    expect(postman.addAdminsToWorkspace).toHaveBeenCalledWith('ws-123', '101,102');
    expect(postman.importV2Collection).toHaveBeenCalledTimes(3);
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.injectTests).not.toHaveBeenCalled();
    expect(postman.injectContractTests).not.toHaveBeenCalled();
    expect(order.some((name) => name.includes('[Smoke]'))).toBe(true);
    expect(order.some((name) => name.includes('[Contract]'))).toBe(true);
    expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalledWith(
      'spec-123',
      [
        expect.objectContaining({
          collectionId: 'col-baseline',
          options: expect.objectContaining({
            parametersResolution: 'Example',
            requestNameSource: 'Fallback',
            folderStrategy: 'Paths'
          }),
          syncOptions: { syncExamples: true }
        }),
        expect.objectContaining({
          collectionId: 'col-smoke',
          syncOptions: { syncExamples: true }
        }),
        expect.objectContaining({
          collectionId: 'col-contract',
          syncOptions: { syncExamples: true }
        })
      ]
    );
    expect(internalIntegration.settleSpecificationCollectionRelations).toHaveBeenCalledWith(
      'spec-123',
      expect.arrayContaining(['col-baseline', 'col-smoke', 'col-contract'])
    );
    expect(internalIntegration.listSpecificationCollectionRelations).toHaveBeenCalledWith('spec-123');
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      'workspace-id': 'ws-123',
      'workspace-name': '[AF] core-payments',
      'spec-id': 'spec-123',
      'baseline-collection-id': 'col-baseline',
      'smoke-collection-id': 'col-smoke',
      'contract-collection-id': 'col-contract'
    });
    expect(outputs['collections-json']).toBe(
      JSON.stringify({
        baseline: 'col-baseline',
        contract: 'col-contract',
        smoke: 'col-smoke'
      })
    );
    expect(outputs['lint-summary-json']).toBe(
      JSON.stringify({
        status: 'skipped',
        reason: 'bootstrap does not invoke the Postman CLI lint'
      })
    );
  });

  it('syncs additional local collections without linking them as generated spec collections', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-additional-collections-run-'));
    mkdirSync(join(workspace, 'postman/curated/nested'), { recursive: true });
    mkdirSync(join(workspace, '.postman'), { recursive: true });
    writeFileSync(
      join(workspace, 'postman/curated/payments.json'),
      JSON.stringify(createCuratedCollection('Payments curated'), null, 2)
    );
    writeFileSync(
      join(workspace, 'postman/curated/nested/refunds.yaml'),
      stringifyYaml(createCuratedCollection('Refunds curated'))
    );
    writeFileSync(
      join(workspace, '.postman/resources.yaml'),
      stringifyYaml({
        workspace: { id: 'ws-existing' },
        cloudResources: {
          additionalCollections: {
            '../postman/curated/payments.json': 'col-payments-existing'
          }
        }
      })
    );

    try {
      await withCwd(workspace, async () => {
        const { core } = createCoreStub();
        const postman = createRollbackPostman({
          createCollection: vi.fn().mockResolvedValue('col-refunds-created'),
          updateCollection: vi.fn().mockResolvedValue(undefined)
        });
        const internalIntegration = createRollbackIntegration();

        await runExistingSpecBootstrap(postman, {
          core,
          internalIntegration,
          resourcesState: { read: readResourcesState, write: writeResourcesState },
          inputs: {
            additionalCollectionsDir: 'postman/curated',
            baselineCollectionId: 'col-baseline-existing',
            collectionSyncMode: 'version',
            contractCollectionId: 'col-contract-existing',
            releaseLabel: 'v1',
            smokeCollectionId: 'col-smoke-existing'
          }
        });

        expect(postman.createCollection).toHaveBeenCalledWith(
          'ws-existing',
          expect.objectContaining({
            info: expect.objectContaining({ name: 'Refunds curated' })
          }),
          expect.objectContaining({ onRootCreated: expect.any(Function) })
        );
        expect(postman.updateCollection).toHaveBeenCalledWith(
          'col-payments-existing',
          expect.objectContaining({
            info: expect.objectContaining({ name: 'Payments curated' })
          })
        );
        const resources = parseYaml(readFileSync('.postman/resources.yaml', 'utf8'));
        expect(resources.canonical?.additionalCollections).toMatchObject({
          '../postman/curated/nested/refunds.yaml': 'col-refunds-created',
          '../postman/curated/payments.json': 'col-payments-existing'
        });
        expect(resources.workspace).toEqual({ id: 'ws-existing' });
        expect(resources.canonical?.specs).toEqual({
          'spec-url:https://example.test/openapi.yaml': 'spec-existing'
        });
        expect(resources.canonical?.collections).toMatchObject({
          '../postman/collections/core-payments v1': 'col-baseline-generated',
          '../postman/collections/[Smoke] core-payments v1': 'col-smoke-generated',
          '../postman/collections/[Contract] core-payments v1': 'col-contract-generated'
        });

        // Version mode uses fresh local import (not Spec Hub generate/inject/sync).
        expect(postman.importV2Collection).toHaveBeenCalledTimes(3);
        expect(postman.injectTests).not.toHaveBeenCalled();
        expect(postman.injectContractTests).not.toHaveBeenCalled();
        expect(postman.tagCollection).toHaveBeenCalledTimes(3);
        expect(postman.tagCollection).not.toHaveBeenCalledWith(
          'col-payments-existing',
          expect.any(Array)
        );
        expect(postman.tagCollection).not.toHaveBeenCalledWith(
          'col-refunds-created',
          expect.any(Array)
        );
        expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalledWith(
          'spec-existing',
          [
            expect.objectContaining({
              collectionId: 'col-baseline-generated',
              options: expect.any(Object),
              syncOptions: { syncExamples: true }
            }),
            expect.objectContaining({
              collectionId: 'col-smoke-generated',
              syncOptions: { syncExamples: true }
            }),
            expect.objectContaining({
              collectionId: 'col-contract-generated',
              syncOptions: { syncExamples: true }
            })
          ]
        );
        expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('supports workspace and spec onboarding without generated collection assets', async () => {
    const postman = createRollbackPostman();
    const internalIntegration = createRollbackIntegration();

    const result = await runExistingSpecBootstrap(postman, {
      inputs: {
        additionalCollectionsDir: 'does-not-need-to-exist',
        baselineCollectionId: 'col-baseline-existing',
        contractCollectionId: 'col-contract-existing',
        smokeCollectionId: 'col-smoke-existing',
        onboardingScope: 'spec-only'
      },
      internalIntegration
    });

    expect(result).toMatchObject({
      'workspace-id': 'ws-existing',
      'spec-id': 'spec-existing',
      'baseline-collection-id': '',
      'smoke-collection-id': '',
      'contract-collection-id': '',
      'collections-json': JSON.stringify({ baseline: '', contract: '', smoke: '' })
    });
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.importV2Collection).not.toHaveBeenCalled();
    expect(postman.deepUpdateV2Collection).not.toHaveBeenCalled();
    expect(postman.injectContractTests).not.toHaveBeenCalled();
    expect(postman.injectTests).not.toHaveBeenCalled();
    expect(postman.tagCollection).not.toHaveBeenCalled();
    expect(postman.createCollection).not.toHaveBeenCalled();
    expect(postman.updateCollection).not.toHaveBeenCalled();
    expect(internalIntegration.linkCollectionsToSpecification).not.toHaveBeenCalled();
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
    expect(internalIntegration.findWorkspaceForRepo).toHaveBeenCalledTimes(1);
  });

  it('checkpoints an authored collection root and resumes it after population fails', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-spec-additional-'));
    mkdirSync(join(workspace, 'postman/curated'), { recursive: true });
    writeFileSync(join(workspace, 'postman/curated/payments.json'),
      JSON.stringify(createCuratedCollection('Payments curated')));
    writeFileSync(join(workspace, 'postman/curated/refunds.json'),
      JSON.stringify(createCuratedCollection('Refunds curated')));

    try {
      await withCwd(workspace, async () => {
        let checkpoint: ReturnType<typeof readResourcesState> = null;
        const resourcesState = {
          read: () => checkpoint,
          write: vi.fn((state) => { checkpoint = structuredClone(state); })
        };
        let createdRoots = 0;
        const createCollection = vi.fn(async (_workspaceId: string, _collection: unknown,
          options?: { onRootCreated?: (id: string) => void | Promise<void> }) => {
          const id = createdRoots++ === 0 ? 'col-created' : 'col-failed';
          await options?.onRootCreated?.(id);
          if (id === 'col-failed') throw new Error('population failed');
          return id;
        });
        const postman = createRollbackPostman({ createCollection });
        const action = createCoreStub();
        const inputs = { additionalCollectionsDir: 'postman/curated',
          onboardingScope: 'spec-with-additional-collections' as const };
        await expect(runExistingSpecBootstrap(postman, { core: action.core, inputs, resourcesState }))
          .rejects.toThrow(/population failed/);
        expect(checkpoint).toMatchObject({
          workspace: { id: 'ws-existing' },
          cloudResources: { additionalCollections: {
            '../postman/curated/payments.json': 'col-created',
            '../postman/curated/refunds.json': 'col-failed'
          } }
        });
        expect(action.warnings.join('\n')).toContain('col-created');

        const result = await runExistingSpecBootstrap(postman, { inputs, resourcesState });
        expect(result['collections-json']).toBe(JSON.stringify({ baseline: '', contract: '', smoke: '' }));
        expect(JSON.parse(result['additional-collections-json'])).toMatchObject([{
          collectionId: 'col-created', displayPath: 'postman/curated/payments.json',
          name: 'Payments curated', resourcePath: '../postman/curated/payments.json'
        }, {
          collectionId: 'col-failed', name: 'Refunds curated'
        }]);
        expect(createCollection).toHaveBeenCalledTimes(2);
        expect(postman.updateCollection).toHaveBeenCalledWith(
          'col-created', expect.objectContaining({ info: expect.any(Object) })
        );
        expect([postman.importV2Collection, postman.tagCollection]
          .every((mock) => mock.mock.calls.length === 0)).toBe(true);

        const unownedPostman = createRollbackPostman({
          findWorkspacesByName: vi.fn().mockResolvedValue([{ id: 'ws-name', name: 'core-payments' }])
        });
        await expect(runExistingSpecBootstrap(unownedPostman, { inputs: {
          ...inputs, teamId: '123', workspaceId: undefined } }))
          .rejects.toThrow(/ADDITIONAL_COLLECTIONS_WORKSPACE_ID_REQUIRED/);
        expect(unownedPostman.updateSpec).not.toHaveBeenCalled();
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('rejects duplicate authored collection names before mutation', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-spec-additional-duplicates-'));
    mkdirSync(join(workspace, 'postman/curated'), { recursive: true });
    const duplicate = JSON.stringify(createCuratedCollection('Payments curated'));
    writeFileSync(join(workspace, 'postman/curated/payments.json'), duplicate);
    writeFileSync(join(workspace, 'postman/curated/payments-copy.json'), duplicate);

    try {
      await withCwd(workspace, async () => {
        await expect(runGatedValidation(createInputs({ additionalCollectionsDir: 'postman/curated',
          onboardingScope: 'spec-with-additional-collections' }), {
          tier: 'gated', strategy: 'publish-gate', identity: { provider: 'github', refKind: 'branch', isPrContext: false, isForkPr: false }, reason: 'test'
        }, createCoreStub().core)).rejects.toThrow(/ADDITIONAL_COLLECTION_NAME_CONFLICT/);

        const postman = createRollbackPostman();
        await expect(runExistingSpecBootstrap(postman, { inputs: {
          additionalCollectionsDir: 'postman/curated',
          onboardingScope: 'spec-with-additional-collections'
        } })).rejects.toThrow(/ADDITIONAL_COLLECTION_NAME_CONFLICT/);
        expect(postman.updateSpec).not.toHaveBeenCalled();
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  // The branch gate is the credential-free PR check. Root-content problems have
  // to surface there rather than passing review and breaking the canonical
  // publish, which is the same fail-fast contract additional-collections has.
  it('rejects broken collection-root content during a gated run', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-gated-root-content-'));
    mkdirSync(join(workspace, '.postman/scripts'), { recursive: true });
    writeFileSync(join(workspace, '.postman/scripts/broken.js'), 'pm.request.headers.add({ key: "X" ');

    const gatedDecision = {
      tier: 'gated' as const,
      strategy: 'publish-gate' as const,
      identity: {
        provider: 'github' as const,
        refKind: 'branch' as const,
        isPrContext: false,
        isForkPr: false
      },
      reason: 'test'
    };
    const scriptsFor = (scriptPath: string) =>
      JSON.stringify({ schemaVersion: 1, roles: { '*': { beforeRequest: scriptPath } } });

    try {
      await withCwd(workspace, async () => {
        await expect(
          runGatedValidation(
            createInputs({ collectionScriptsJson: scriptsFor('.postman/scripts/missing.js') }),
            gatedDecision,
            createCoreStub().core
          )
        ).rejects.toThrow(/COLLECTION_SCRIPT_UNREADABLE/);

        await expect(
          runGatedValidation(
            createInputs({ collectionScriptsJson: scriptsFor('.postman/scripts/broken.js') }),
            gatedDecision,
            createCoreStub().core
          )
        ).rejects.toThrow(/COLLECTION_SCRIPT_UNPARSABLE/);

        await expect(
          runGatedValidation(
            createInputs({ collectionVariablesJson: '{"schemaVersion":2,"roles":{}}' }),
            gatedDecision,
            createCoreStub().core
          )
        ).rejects.toThrow(/COLLECTION_VARIABLES_JSON_INVALID/);
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  // These inputs only ever apply to generated roles, so pairing them with a
  // scope that produces none is a misconfiguration. Both paths must agree:
  // accepting on one and rejecting on the other is how a PR gate passes work
  // that the canonical run silently drops, or vice versa.
  it.each(['spec-only', 'spec-with-additional-collections'] as const)(
    'rejects collection-root content on both paths under onboarding-scope %s',
    async (onboardingScope) => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-scope-root-content-'));
      mkdirSync(join(workspace, '.postman/scripts'), { recursive: true });
      mkdirSync(join(workspace, 'postman/curated'), { recursive: true });
      writeFileSync(join(workspace, '.postman/scripts/signer.js'), '// signer');
      writeFileSync(
        join(workspace, 'postman/curated/payments.json'),
        JSON.stringify(createCuratedCollection('Payments curated'))
      );

      const scopedInputs = {
        onboardingScope,
        additionalCollectionsDir: 'postman/curated',
        collectionScriptsJson: JSON.stringify({
          schemaVersion: 1,
          roles: { '*': { beforeRequest: '.postman/scripts/signer.js' } }
        })
      };

      try {
        await withCwd(workspace, async () => {
          // Branch gate.
          await expect(
            runGatedValidation(createInputs(scopedInputs), {
              tier: 'gated',
              strategy: 'publish-gate',
              identity: { provider: 'github', refKind: 'branch', isPrContext: false, isForkPr: false },
              reason: 'test'
            }, createCoreStub().core)
          ).rejects.toThrow(/COLLECTION_ROOT_CONTENT_UNSUPPORTED_SCOPE/);

          // Publish path, and it must refuse before touching the spec.
          const postman = createRollbackPostman();
          await expect(
            runExistingSpecBootstrap(postman, { inputs: scopedInputs })
          ).rejects.toThrow(/COLLECTION_ROOT_CONTENT_UNSUPPORTED_SCOPE/);
          expect(postman.updateSpec).not.toHaveBeenCalled();
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  );

  it('rejects authored collection sync from preview runs before mutation', async () => {
    const previousDecision = process.env.POSTMAN_BRANCH_DECISION;
    process.env.POSTMAN_BRANCH_DECISION = JSON.stringify({
      tier: 'preview', strategy: 'preview',
      identity: { provider: 'github', headBranch: 'feature/test' }, reason: 'test preview decision'
    });
    const postman = createRollbackPostman();
    try {
      const action = createCoreStub({
        'project-name': 'core-payments',
        'spec-url': 'https://example.test/openapi.yaml',
        'additional-collections-dir': 'not-read',
        'onboarding-scope': 'spec-with-additional-collections'
      });
      await expect(runAction(action.core, createExecStub(), createIoStub()))
        .rejects.toThrow(/does not sync authored collections from preview runs/);
      expect(action.secrets).toEqual([]);

      await expect(runExistingSpecBootstrap(postman, {
        inputs: {
          additionalCollectionsDir: 'not-read',
          onboardingScope: 'spec-with-additional-collections'
        }
      })).rejects.toThrow(/does not sync authored collections from preview runs/);
      expect(postman.updateSpec).not.toHaveBeenCalled();
      expect(postman.createCollection).not.toHaveBeenCalled();
    } finally {
      if (previousDecision === undefined) delete process.env.POSTMAN_BRANCH_DECISION;
      else process.env.POSTMAN_BRANCH_DECISION = previousDecision;
    }
  });

  it('drops tracked asset ids when spec-only onboarding targets a different workspace', async () => {
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockResolvedValue('spec-target')
    });
    const writes: Array<Record<string, unknown>> = [];
    const trackedState = {
      version: 2,
      workspace: { id: 'ws-prior' },
      canonical: {
        collections: {
          '../postman/collections/core-payments': 'col-prior'
        },
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-prior'
        }
      },
      cloudResources: {
        collections: {
          '../postman/collections/core-payments': 'col-prior'
        },
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-prior'
        }
      }
    };

    const result = await runExistingSpecBootstrap(postman, {
      inputs: {
        workspaceId: 'ws-target',
        specId: undefined,
        onboardingScope: 'spec-only'
      },
      resourcesState: {
        read: () => trackedState,
        write: (state) => writes.push(structuredClone(state))
      }
    });

    expect(result).toMatchObject({
      'workspace-id': 'ws-target',
      'spec-id': 'spec-target',
      'baseline-collection-id': '',
      'smoke-collection-id': '',
      'contract-collection-id': ''
    });
    expect(writes.at(-1)).toMatchObject({
      workspace: { id: 'ws-target' },
      cloudResources: {
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-target'
        }
      }
    });
    expect(writes.at(-1)).not.toHaveProperty('canonical');
    expect(writes.at(-1)).not.toHaveProperty('cloudResources.collections');
    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-target',
      'core-payments',
      expect.any(String),
      '3.1'
    );
    expect(postman.updateSpec).not.toHaveBeenCalled();
  });

  it('preserves prior tracked state when a different-workspace spec-only upload fails', async () => {
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockRejectedValue(new Error('spec upload failed'))
    });
    const writes: Array<Record<string, unknown>> = [];
    const trackedState = {
      version: 2,
      workspace: { id: 'ws-prior' },
      cloudResources: {
        collections: {
          '../postman/collections/core-payments': 'col-prior'
        },
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-prior'
        }
      }
    };

    await expect(
      runExistingSpecBootstrap(postman, {
        inputs: {
          workspaceId: 'ws-target',
          specId: undefined,
          onboardingScope: 'spec-only'
        },
        resourcesState: {
          read: () => trackedState,
          write: (state) => writes.push(structuredClone(state))
        }
      })
    ).rejects.toThrow(/spec upload failed/);

    expect(writes).toEqual([]);
    expect(trackedState).toEqual({
      version: 2,
      workspace: { id: 'ws-prior' },
      cloudResources: {
        collections: {
          '../postman/collections/core-payments': 'col-prior'
        },
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-prior'
        }
      }
    });
  });

  it('drops tracked asset ids when spec-only onboarding adopts a different linked workspace', async () => {
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockResolvedValue('spec-target')
    });
    const writes: Array<Record<string, unknown>> = [];
    const trackedState = {
      version: 2,
      workspace: { id: 'ws-prior' },
      cloudResources: {
        collections: {
          '../postman/collections/core-payments': 'col-prior'
        },
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-prior'
        }
      }
    };
    const findWorkspaceForRepo = vi.fn().mockResolvedValue({
      state: 'linked-visible',
      workspace: { id: 'ws-target', name: 'Target Workspace' }
    });

    const result = await runExistingSpecBootstrap(postman, {
      inputs: {
        workspaceId: undefined,
        specId: undefined,
        onboardingScope: 'spec-only'
      },
      internalIntegration: createRollbackIntegration({ findWorkspaceForRepo }),
      resourcesState: {
        read: () => trackedState,
        write: (state) => writes.push(structuredClone(state))
      }
    });

    expect(result).toMatchObject({
      'workspace-id': 'ws-target',
      'spec-id': 'spec-target',
      'baseline-collection-id': '',
      'smoke-collection-id': '',
      'contract-collection-id': ''
    });
    expect(findWorkspaceForRepo).toHaveBeenCalledWith(
      'https://github.com/postman-cs/bootstrap-action-test'
    );
    expect(findWorkspaceForRepo).toHaveBeenCalledTimes(1);
    expect(writes.at(-1)).toMatchObject({
      workspace: { id: 'ws-target' },
      cloudResources: {
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-target'
        }
      }
    });
    expect(writes.at(-1)).not.toHaveProperty('cloudResources.collections');
    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-target',
      'core-payments',
      expect.any(String),
      '3.1'
    );
    expect(postman.getSpecContent).not.toHaveBeenCalled();
    expect(postman.updateSpec).not.toHaveBeenCalled();
  });

  it('preserves legacy tracked asset ids in full scope when workspace state is absent', async () => {
    const postman = createRollbackPostman({
      getSpecContent: vi.fn().mockResolvedValue(VALID_SPEC_31)
    });
    const trackedState = {
      version: 2,
      cloudResources: {
        collections: {
          '../postman/collections/core-payments': 'col-baseline-tracked',
          '../postman/collections/[Smoke] core-payments': 'col-smoke-tracked',
          '../postman/collections/[Contract] core-payments': 'col-contract-tracked'
        },
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-tracked'
        }
      }
    };

    const result = await runExistingSpecBootstrap(postman, {
      inputs: {
        workspaceId: 'ws-target',
        specId: undefined,
        baselineCollectionId: undefined,
        smokeCollectionId: undefined,
        contractCollectionId: undefined,
        onboardingScope: 'full'
      },
      resourcesState: {
        read: () => trackedState,
        write: vi.fn()
      }
    });

    expect(result).toMatchObject({
      'workspace-id': 'ws-target',
      'spec-id': 'spec-tracked',
      'baseline-collection-id': 'col-baseline-tracked',
      'smoke-collection-id': 'col-smoke-tracked',
      'contract-collection-id': 'col-contract-tracked'
    });
    expect(postman.getSpecContent).toHaveBeenCalledWith('spec-tracked');
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
  });

  it('does not reuse tracked asset ids without a tracked workspace owner', async () => {
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockResolvedValue('spec-target')
    });
    const trackedState = {
      version: 2,
      cloudResources: {
        specs: {
          'spec-url:https://example.test/openapi.yaml': 'spec-unowned'
        }
      }
    };

    const result = await runExistingSpecBootstrap(postman, {
      inputs: {
        workspaceId: 'ws-target',
        specId: undefined,
        onboardingScope: 'spec-only'
      },
      resourcesState: {
        read: () => trackedState,
        write: vi.fn()
      }
    });

    expect(result['spec-id']).toBe('spec-target');
    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-target',
      'core-payments',
      expect.any(String),
      '3.1'
    );
    expect(postman.getSpecContent).not.toHaveBeenCalled();
    expect(postman.updateSpec).not.toHaveBeenCalled();
  });

  it('uploads original preserve-mode bytes while local conversion consumes the bundled compatibility document', async () => {
    const source = `openapi: 3.0.3
info: { title: Nullable Test, version: 1.0.0 }
paths:
  /referenced:
    $ref: 'https://example.test/path-item.yaml#/PathItem'
components:
  schemas:
    Criteria:
      type: object
      properties:
        value:
          oneOf:
            - type: string
            - type: 'null'
`;
    const external = `PathItem:
  get:
    operationId: getReferenced
    responses:
      '200':
        description: OK
        content:
          application/json:
            schema:
              $ref: 'https://example.test/openapi.yaml#/components/schemas/Criteria'
`;
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockResolvedValue('spec-nullable')
    });
    const execStub = createExecStub();
    const specFetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://example.test/openapi.yaml') return new Response(source, { status: 200 });
      if (url === 'https://example.test/path-item.yaml') return new Response(external, { status: 200 });
      throw new Error(`unexpected converter/fallback fetch ${url}`);
    });

    const result = await runBootstrap(
      createInputs({
        preserveOas30TypeNull: true,
        workspaceId: 'ws-existing'
      }),
      {
        core: createCoreStub().core,
        exec: execStub,
        internalIntegration: createRollbackIntegration(),
        io: createIoStub(),
        postman: withContractHelpers(postman),
        specFetcher
      }
    );

    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-existing',
      'core-payments',
      source,
      '3.0'
    );
    expect(result['lint-summary-json']).toBe(
      JSON.stringify({
        status: 'skipped',
        reason: 'bootstrap does not invoke the Postman CLI lint'
      })
    );
    expect(specFetcher.mock.calls.map(([input]) => String(input))).toEqual([
      'https://example.test/openapi.yaml',
      'https://example.test/path-item.yaml'
    ]);
    expect(postman.importV2Collection).toHaveBeenCalledTimes(3);
    for (const [, collection] of postman.importV2Collection.mock.calls) {
      expect(JSON.stringify(collection)).toContain('referenced');
      expect(JSON.stringify(collection)).toContain('getReferenced');
    }
    expect(execStub.getExecOutput).not.toHaveBeenCalled();
  });

  it('persists current bootstrap resource state before additional collection mappings', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-additional-fresh-state-'));
    mkdirSync(join(workspace, 'postman/curated'), { recursive: true });
    writeFileSync(
      join(workspace, 'postman/curated/payments.json'),
      JSON.stringify(createCuratedCollection('Payments curated'), null, 2)
    );
    writeFileSync(join(workspace, 'openapi.yaml'), VALID_SPEC_31);

    try {
      await withCwd(workspace, async () => {
        const postman = createRollbackPostman({
          createCollection: vi.fn().mockResolvedValue('col-payments-created')
        });

        await runExistingSpecBootstrap(postman, {
          resourcesState: { read: readResourcesState, write: writeResourcesState },
          inputs: {
            additionalCollectionsDir: 'postman/curated',
            baselineCollectionId: 'col-baseline-existing',
            collectionSyncMode: 'version',
            contractCollectionId: 'col-contract-existing',
            releaseLabel: 'v1',
            smokeCollectionId: 'col-smoke-existing',
            specPath: 'openapi.yaml',
            specUrl: ''
          }
        });

        const resources = parseYaml(readFileSync('.postman/resources.yaml', 'utf8'));
        expect(resources).toMatchObject({
          workspace: { id: 'ws-existing' },
          canonical: {
            specs: {
              '../openapi.yaml': 'spec-existing'
            },
            collections: {
              '../postman/collections/core-payments v1': 'col-baseline-generated',
              '../postman/collections/[Smoke] core-payments v1': 'col-smoke-generated',
              '../postman/collections/[Contract] core-payments v1': 'col-contract-generated'
            },
            additionalCollections: {
              '../postman/curated/payments.json': 'col-payments-created'
            }
          }
        });
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('does not persist spec/collection state when linking fails after additional collections sync', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-additional-link-fail-'));
    mkdirSync(join(workspace, 'postman/curated'), { recursive: true });
    writeFileSync(
      join(workspace, 'postman/curated/payments.json'),
      JSON.stringify(createCuratedCollection('Payments curated'), null, 2)
    );
    writeFileSync(join(workspace, 'openapi.yaml'), VALID_SPEC_31);

    const writes: Array<Record<string, unknown>> = [];
    try {
      await withCwd(workspace, async () => {
        const postman = createRollbackPostman({
          createCollection: vi.fn().mockResolvedValue('col-payments-created')
        });
        const internalIntegration = createRollbackIntegration({
          linkCollectionsToSpecification: vi.fn().mockRejectedValue(new Error('link failed after additional'))
        });

        await expect(
          runExistingSpecBootstrap(postman, {
            internalIntegration,
            resourcesState: {
              read: () => null,
              write: (state) => {
                writes.push(structuredClone(state) as Record<string, unknown>);
              }
            },
            inputs: {
              additionalCollectionsDir: 'postman/curated',
              baselineCollectionId: 'col-baseline-existing',
              collectionSyncMode: 'version',
              contractCollectionId: 'col-contract-existing',
              releaseLabel: 'v1',
              smokeCollectionId: 'col-smoke-existing',
              specPath: 'openapi.yaml',
              specUrl: ''
            }
          })
        ).rejects.toThrow(/link failed after additional/);

        expect(postman.createCollection).toHaveBeenCalled();
        expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalled();
        // Workspace identity may persist before imports, but newly imported
        // OpenAPI IDs must not become durable until link/readback/tags succeed.
        expect(writes.length).toBeGreaterThan(0);
        const hasOpenApiCollections = writes.some((state) => {
          const cloud = (state.cloudResources ?? state.canonical) as
            | { collections?: Record<string, string> }
            | undefined;
          return Object.keys(cloud?.collections ?? {}).length === 3;
        });
        expect(hasOpenApiCollections).toBe(false);
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('rejects invalid additional collections before bootstrap side effects', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-additional-invalid-'));
    mkdirSync(join(workspace, 'postman/curated'), { recursive: true });
    writeFileSync(
      join(workspace, 'postman/curated/not-a-collection.json'),
      JSON.stringify({ item: [] }, null, 2)
    );

    try {
      await withCwd(workspace, async () => {
        const execStub = createExecStub();
        const postman = createRollbackPostman({
          createCollection: vi.fn().mockResolvedValue('col-created'),
          updateCollection: vi.fn().mockResolvedValue(undefined)
        });

        for (const protocol of ['openapi', 'graphql'] as const) {
          await expect(
            runExistingSpecBootstrap(postman, {
              exec: execStub,
              inputs: {
                additionalCollectionsDir: 'postman/curated',
                protocol
              }
            })
          ).rejects.toThrow(/ADDITIONAL_COLLECTION_INVALID/);
        }

        expect(execStub.exec).not.toHaveBeenCalled();
        expect(postman.createCollection).not.toHaveBeenCalled();
        expect(postman.updateCollection).not.toHaveBeenCalled();
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('uses postman-governance-group repository custom property when no explicit group is provided', async () => {
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockResolvedValue('spec-123')
    });
    const internalIntegration = createRollbackIntegration();
    const github = {
      getRepositoryCustomProperty: vi.fn().mockResolvedValue('Core Banking')
    };

    await runExistingSpecBootstrap(postman, {
      github,
      inputs: {
        domain: undefined,
        githubToken: 'gh-token',
        repoSlug: 'postman-cs/bootstrap-action-test'
      },
      internalIntegration
    });

    expect(github.getRepositoryCustomProperty).toHaveBeenCalledWith('postman-governance-group');
    expect(internalIntegration.assignWorkspaceToGovernanceGroup).toHaveBeenCalledWith(
      'ws-existing',
      '',
      '{"core-banking":"Core Banking"}',
      'Core Banking'
    );
  });

  it('warns with repository, property, masked cause, and remediation when governance property read fails', async () => {
    const { core, warnings } = createCoreStub();
    const postman = createRollbackPostman({
      uploadSpec: vi.fn().mockResolvedValue('spec-123')
    });
    const internalIntegration = createRollbackIntegration();
    const github = {
      getRepositoryCustomProperty: vi
        .fn()
        .mockRejectedValue(new Error('GET properties failed with 403 - token gh-secret-token-xyz denied'))
    };

    await runExistingSpecBootstrap(postman, {
      core,
      github,
      inputs: {
        domain: undefined,
        githubToken: 'gh-secret-token-xyz',
        repoSlug: 'postman-cs/bootstrap\u2028action-test'
      },
      internalIntegration
    });

    const propertyWarning = warnings.find((warning) =>
      warning.includes('Could not read GitHub repository property postman-governance-group')
    );
    expect(propertyWarning).toBeDefined();
    expect(propertyWarning).toContain('repository postman-cs/bootstrap action-test');
    expect(propertyWarning).toContain('Remediation:');
    expect(propertyWarning).toMatch(/custom-property read permission|set governance-group explicitly/i);
    expect(propertyWarning).toContain('[REDACTED]');
    expect(propertyWarning).not.toContain('gh-secret-token-xyz');
    expect(propertyWarning).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it('uploads the bundled OpenAPI document used for dynamic contract validation', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi
        .fn()
        .mockImplementation(async (_specId: string, _projectName: string, prefix: string) => {
          if (prefix === '') return 'col-baseline';
          if (prefix === '[Smoke]') return 'col-smoke';
          return 'col-contract';
        }),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const rootSpec = `openapi: 3.1.0
info: { title: Test API, version: 1.0.0 }
paths:
  /payments:
    get:
      summary: GET /payments
      responses:
        '200':
          $ref: 'https://example.test/components.yaml#/components/responses/PaymentList'
`;
    const componentsSpec = `components:
  responses:
    PaymentList:
      description: OK
      content:
        application/json:
          schema:
            type: object
`;
    const specFetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const href = typeof url === 'string'
        ? url
        : url instanceof URL
          ? url.toString()
          : url.url;
      return new Response(href.includes('components.yaml') ? componentsSpec : rootSpec, { status: 200 });
    });

    await runBootstrap(createInputs(), {
      core,
      exec: execStub,
      io: createIoStub(),
      postman: withContractHelpers(postman),
      specFetcher
    });

    const uploadedContent = vi.mocked(postman.uploadSpec).mock.calls[0]?.[2] as string;
    expect(uploadedContent).not.toContain('components.yaml');
    const uploaded = JSON.parse(uploadedContent) as {
      paths: Record<string, { get: { responses: Record<string, { description?: string }> } }>;
    };
    expect(uploaded.paths['/payments']?.get.responses['200']?.description).toBe('OK');
  });

  it('skips spec update, version tag, and rollback when existing content hash matches (no-op sync)', async () => {
    const { core, infos } = createCoreStub();
    const tagSpecVersion = vi.fn();
    const postman = createRollbackPostman({
      getSpecContent: vi.fn().mockResolvedValue(VALID_SPEC_31),
      tagSpecVersion
    });

    await runExistingSpecBootstrap(postman, { core });

    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(tagSpecVersion).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(
      infos.some((info) => info.includes('Spec content unchanged'))
    ).toBe(true);
  });

  // A signer script or variable manifest can change while the spec does not.
  // If the unchanged-spec branch still short-circuits, that edit never reaches
  // payload comparison and the remote collections keep the stale script with no
  // warning. Regeneration is safe here because the per-role payload digest
  // comparison is what suppresses the write.
  it('still regenerates collections on an unchanged spec when collection-root content is configured', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'root-content-noop-'));
    mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
    writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

    await withCwd(dir, async () => {
      const { core, infos } = createCoreStub();
      const postman = createRollbackPostman({
        getSpecContent: vi.fn().mockResolvedValue(VALID_SPEC_31)
      });

      await runExistingSpecBootstrap(postman, {
        core,
        inputs: {
          collectionScriptsJson: JSON.stringify({
            schemaVersion: 1,
            roles: { '*': { beforeRequest: '.postman/scripts/signer.js' } }
          })
        }
      });

      // The Spec Hub update is still correctly skipped; only the collection
      // regeneration skip must not fire.
      expect(infos.some((info) => info.includes('skipping Spec Hub update'))).toBe(true);
      expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(false);
    });
  });

  // Removal cannot be caught retroactively (the run that removes the inputs
  // never sees this code path), so the audit trail has to be logged now,
  // every time the feature is actually used, regardless of sync mode or
  // whether the spec changed.
  it('warns at configure time that removing collection-root content later goes undetected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'root-content-configure-warn-'));
    mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
    writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

    await withCwd(dir, async () => {
      const { core, warnings } = createCoreStub();
      const postman = createRollbackPostman({
        getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
      });

      await runExistingSpecBootstrap(postman, {
        core,
        inputs: {
          collectionScriptsJson: JSON.stringify({
            schemaVersion: 1,
            roles: { '*': { beforeRequest: '.postman/scripts/signer.js' } }
          })
        }
      });

      expect(
        warnings.some(
          (warning) => warning.includes('removing these inputs') && warning.includes('is not detected')
        )
      ).toBe(true);
    });
  });

  it('does not warn about collection-root removal when the inputs are not configured at all', async () => {
    const { core, warnings } = createCoreStub();
    const postman = createRollbackPostman({
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    });

    await runExistingSpecBootstrap(postman, { core });

    expect(warnings.some((warning) => warning.includes('removing these inputs'))).toBe(false);
  });

  // Only `refresh` fetches the rollback snapshots the payload-digest comparison
  // needs, so only there is regenerating write-free. Under `version` there is
  // no snapshot and no comparison, and bypassing the fast path would publish
  // three fresh collection versions on every idempotent rerun.
  it('keeps the unchanged-spec fast path under collection-sync-mode version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'root-content-version-'));
    mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
    writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

    await withCwd(dir, async () => {
      const { core, infos } = createCoreStub();
      const postman = createRollbackPostman({
        getSpecContent: vi.fn().mockResolvedValue(VALID_SPEC_31)
      });

      await runExistingSpecBootstrap(postman, {
        core,
        inputs: {
          collectionSyncMode: 'version',
          releaseLabel: 'v1.0.0',
          collectionScriptsJson: JSON.stringify({
            schemaVersion: 1,
            roles: { '*': { beforeRequest: '.postman/scripts/signer.js' } }
          })
        }
      });

      expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(true);
    });
  });

  it('warns once about the non-standard version+root-content combination, with no other behavior change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'root-content-version-warn-'));
    mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
    writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

    await withCwd(dir, async () => {
      const { core, infos, warnings } = createCoreStub();
      const postman = createRollbackPostman({
        getSpecContent: vi.fn().mockResolvedValue(VALID_SPEC_31)
      });

      await runExistingSpecBootstrap(postman, {
        core,
        inputs: {
          collectionSyncMode: 'version',
          releaseLabel: 'v1.0.0',
          collectionScriptsJson: JSON.stringify({
            schemaVersion: 1,
            roles: { '*': { beforeRequest: '.postman/scripts/signer.js' } }
          })
        }
      });

      expect(
        warnings.some((warning) => warning.includes('non-standard combination'))
      ).toBe(true);
      expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(true);
    });
  });

  describe('version-mode receipt-digest precheck', () => {
    const SIGNER_SCRIPTS_JSON = () =>
      JSON.stringify({
        schemaVersion: 1,
        roles: { '*': { beforeRequest: '.postman/scripts/signer.js' } }
      });

    function withReceiptDigestFromExport(
      postman: ReturnType<typeof createRollbackPostman>,
      overrides: Record<string, unknown> = {}
    ) {
      return {
        ...postman,
        readCollectionReceiptDigest: vi.fn(async (collectionUid: string) => {
          const exported = await postman.exportV2Collection(collectionUid);
          return computePayloadDigest(exported);
        }),
        ...overrides
      };
    }

    it('regenerates when the remote receipt digest genuinely diverges from desired content', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'root-content-version-diverge-'));
      mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
      writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer v1', 'utf8');

      await withCwd(dir, async () => {
        const postman = createRollbackPostman({
          getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
        });
        const postmanWithReceipt = withReceiptDigestFromExport(postman);

        // Run 1: spec content differs from Spec Hub, so full generation runs
        // and populates real per-role payloads (including the v1 script).
        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core: createCoreStub().core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        // Edit the signer between runs so the desired payload now differs
        // from what is tracked as remotely committed.
        writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer v2', 'utf8');
        (postman.getSpecContent as ReturnType<typeof vi.fn>).mockResolvedValue(VALID_SPEC_31);

        // Run 2: same spec content as Spec Hub now (specContentUnchanged),
        // same existing collection ids, edited script.
        const { core, infos } = createCoreStub();
        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            baselineCollectionId: 'col-baseline-generated',
            smokeCollectionId: 'col-smoke-generated',
            contractCollectionId: 'col-contract-generated',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(false);
        expect(postmanWithReceipt.importV2Collection).toHaveBeenCalledTimes(6);
      });
    });

    it('stays a true no-op when the remote receipt digest matches desired content', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'root-content-version-match-'));
      mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
      writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

      await withCwd(dir, async () => {
        const postman = createRollbackPostman({
          getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
        });
        const postmanWithReceipt = withReceiptDigestFromExport(postman);

        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core: createCoreStub().core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        (postman.getSpecContent as ReturnType<typeof vi.fn>).mockResolvedValue(VALID_SPEC_31);

        const { core, infos } = createCoreStub();
        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            baselineCollectionId: 'col-baseline-generated',
            smokeCollectionId: 'col-smoke-generated',
            contractCollectionId: 'col-contract-generated',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(true);
        expect(postmanWithReceipt.importV2Collection).toHaveBeenCalledTimes(3);
      });
    });

    it('warns and preserves the skip when a role receipt read fails, rather than failing the run or forcing regeneration', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'root-content-version-error-'));
      mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
      writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

      await withCwd(dir, async () => {
        const postman = createRollbackPostman({
          getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
        });
        const postmanWithReceipt = withReceiptDigestFromExport(postman, {
          readCollectionReceiptDigest: vi.fn(async (collectionUid: string) => {
            if (collectionUid === 'col-baseline-generated') {
              throw new Error('receipt read failed: 503');
            }
            const exported = await postman.exportV2Collection(collectionUid);
            return computePayloadDigest(exported);
          })
        });

        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core: createCoreStub().core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        (postman.getSpecContent as ReturnType<typeof vi.fn>).mockResolvedValue(VALID_SPEC_31);

        const { core, infos, warnings } = createCoreStub();
        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            baselineCollectionId: 'col-baseline-generated',
            smokeCollectionId: 'col-smoke-generated',
            contractCollectionId: 'col-contract-generated',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        expect(
          warnings.some(
            (warning) => warning.includes('baseline') && warning.includes('could not be verified')
          )
        ).toBe(true);
        expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(true);
        expect(postmanWithReceipt.importV2Collection).toHaveBeenCalledTimes(3);
      });
    });

    it('warns and preserves the skip when a role has no receipt yet, rather than failing the run or forcing regeneration', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'root-content-version-noreceipt-'));
      mkdirSync(join(dir, '.postman', 'scripts'), { recursive: true });
      writeFileSync(join(dir, '.postman', 'scripts', 'signer.js'), '// signer', 'utf8');

      await withCwd(dir, async () => {
        const postman = createRollbackPostman({
          getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
        });
        const postmanWithReceipt = withReceiptDigestFromExport(postman, {
          readCollectionReceiptDigest: vi.fn(async (collectionUid: string) => {
            if (collectionUid === 'col-smoke-generated') return undefined;
            const exported = await postman.exportV2Collection(collectionUid);
            return computePayloadDigest(exported);
          })
        });

        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core: createCoreStub().core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        (postman.getSpecContent as ReturnType<typeof vi.fn>).mockResolvedValue(VALID_SPEC_31);

        const { core, infos, warnings } = createCoreStub();
        await runBootstrap(
          createInputs({
            workspaceId: 'ws-existing',
            specId: 'spec-existing',
            baselineCollectionId: 'col-baseline-generated',
            smokeCollectionId: 'col-smoke-generated',
            contractCollectionId: 'col-contract-generated',
            collectionSyncMode: 'version',
            releaseLabel: 'v1.0.0',
            collectionScriptsJson: SIGNER_SCRIPTS_JSON()
          }),
          {
            core,
            exec: createExecStub(),
            io: createIoStub(),
            postman: postmanWithReceipt,
            specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
              new Response(VALID_SPEC_31, { status: 200 })
            )
          }
        );

        expect(
          warnings.some(
            (warning) => warning.includes('smoke') && warning.includes('no semantic receipt yet')
          )
        ).toBe(true);
        expect(infos.some((info) => info.includes('skipping collection regeneration'))).toBe(true);
        expect(postmanWithReceipt.importV2Collection).toHaveBeenCalledTimes(3);
      });
    });
  });

  it('reports a content-changing canonical publish for repo-sync finalization', async () => {
    const { core, outputs } = createCoreStub();
    const tagSpecVersion = vi.fn().mockResolvedValue({ id: 'tag-1', name: 'v1 (deadbee)' });
    const postman = createRollbackPostman({ tagSpecVersion });

    await runExistingSpecBootstrap(postman, {
      core,
      inputs: { githubSha: 'deadbeef0123', releaseLabel: 'v1' }
    });

    expect(tagSpecVersion).not.toHaveBeenCalled();
    expect(outputs['spec-content-changed']).toBe('true');
  });

  it('does not attempt tag conflict handling before repo-sync finalization', { timeout: 30_000 }, async () => {
    const { core, outputs } = createCoreStub();
    const conflict = Object.assign(new Error('tag exists'), { status: 409 });
    const tagSpecVersion = vi.fn().mockRejectedValue(conflict);
    const listSpecVersionTags = vi.fn().mockResolvedValue([{ id: 'tag-9', name: 'v1 (deadbee)' }]);
    const postman = createRollbackPostman({ tagSpecVersion, listSpecVersionTags });

    await runExistingSpecBootstrap(postman, {
      core,
      inputs: { githubSha: 'deadbeef0123', releaseLabel: 'v1' }
    });

    expect(listSpecVersionTags).not.toHaveBeenCalled();
    expect(outputs['spec-version-tag']).toBe('');
  });

  it('leaves tag conflict handling to repo-sync finalization', async () => {
    const { core, outputs, warnings } = createCoreStub();
    const conflict = Object.assign(new Error('tag exists'), { status: 409 });
    const tagSpecVersion = vi.fn().mockRejectedValue(conflict);
    const listSpecVersionTags = vi.fn().mockResolvedValue([{ id: 'tag-7', name: 'my hand tag' }]);
    const postman = createRollbackPostman({ tagSpecVersion, listSpecVersionTags });

    await runExistingSpecBootstrap(postman, { core });

    expect(outputs['spec-version-tag'] ?? '').toBe('');
    expect(warnings.some((warning) => warning.includes('hand-applied tag'))).toBe(false);
  });

  it('does not warn about tag failures before repo-sync finalization', async () => {
    const { core, warnings } = createCoreStub();
    const tagSpecVersion = vi.fn().mockRejectedValue(new Error('gateway hiccup'));
    const postman = createRollbackPostman({ tagSpecVersion });

    await runExistingSpecBootstrap(postman, { core });

    expect(warnings.some((warning) => warning.includes('Spec version tagging failed'))).toBe(false);
  });

  it('snapshots normalized previous spec content before updating an existing spec', async () => {
    const previousRaw = `openapi: 3.1.0
info:
  title: Previous API
  version: 1.0.0
paths:
  /payments:
    get:
      responses:
        '200':
          description: OK
`;
    const expectedPrevious = normalizeSpecDocument(previousRaw, () => undefined);
    const postman = createRollbackPostman({
      getSpecContent: vi.fn().mockResolvedValue(previousRaw)
    });

    await runExistingSpecBootstrap(postman);

    expect(postman.getSpecContent).toHaveBeenCalledWith('spec-existing');
    expect(postman.getSpecContent.mock.invocationCallOrder[0]).toBeLessThan(
      postman.updateSpec.mock.invocationCallOrder[0]
    );
    expect(postman.updateSpec).toHaveBeenCalledTimes(1);
    expect(postman.updateSpec).toHaveBeenNthCalledWith(
      1,
      'spec-existing',
      VALID_SPEC_31,
      'ws-existing'
    );
    expect(expectedPrevious).toContain('summary: GET /payments');
  });

  it.each([
    {
      expectedSkippedCalls: (postman: ReturnType<typeof createRollbackPostman>) => {
        expect(postman.tagCollection).not.toHaveBeenCalled();
      },
      failure: 'import refused',
      name: 'local collection import',
      overrides: {
        importV2Collection: vi.fn().mockRejectedValue(new Error('import refused'))
      }
    },
    {
      expectedSkippedCalls: (postman: ReturnType<typeof createRollbackPostman>) => {
        expect(postman.importV2Collection).toHaveBeenCalled();
      },
      failure: 'tag failed',
      name: 'tagging',
      overrides: {
        tagCollection: vi.fn().mockRejectedValue(new Error('tag failed'))
      }
    },
    {
      expectedSkippedCalls: (
        postman: ReturnType<typeof createRollbackPostman>,
        internalIntegration?: ReturnType<typeof createRollbackIntegration>
      ) => {
        expect(postman.tagCollection).not.toHaveBeenCalled();
        expect(internalIntegration?.syncCollection).not.toHaveBeenCalled();
      },
      failure: 'link failed',
      integrationOverrides: {
        linkCollectionsToSpecification: vi.fn().mockRejectedValue(new Error('link failed'))
      },
      name: 'cloud linking',
      overrides: {}
    },
    {
      expectedSkippedCalls: (
        postman: ReturnType<typeof createRollbackPostman>,
        internalIntegration?: ReturnType<typeof createRollbackIntegration>
      ) => {
        expect(postman.tagCollection).not.toHaveBeenCalled();
        expect(internalIntegration?.syncCollection).not.toHaveBeenCalled();
      },
      failure: 'LOCAL_OPENAPI_LINK_READBACK_FAILED',
      integrationOverrides: {
        settleSpecificationCollectionRelations: vi.fn().mockResolvedValue({
          relations: [],
          attempts: 1
        })
      },
      name: 'link readback',
      overrides: {}
    }
  ])(
    'restores previous spec content and stops downstream work after $name failure',
    async ({ expectedSkippedCalls, failure, integrationOverrides, overrides }) => {
      const { core, outputs, warnings } = createCoreStub();
      const postman = createRollbackPostman(overrides);
      const internalIntegration = integrationOverrides
        ? createRollbackIntegration(integrationOverrides)
        : undefined;

      await expect(
        runExistingSpecBootstrap(postman, {
          core,
          internalIntegration
        })
      ).rejects.toThrow(failure);

      expect(postman.updateSpec).toHaveBeenNthCalledWith(
        1,
        'spec-existing',
        VALID_SPEC_31,
        'ws-existing'
      );
      expect(postman.updateSpec).toHaveBeenLastCalledWith(
        'spec-existing',
        PREVIOUS_SPEC_31,
        'ws-existing'
      );
      expect(postman.updateSpec).toHaveBeenCalledTimes(2);
      expectedSkippedCalls(postman, internalIntegration);
      expect(outputs).toEqual({});
      expect(
        warnings.some((warning) =>
          warning.includes('Restored previous Spec Hub content for spec-existing')
          && warning.includes('sha256=')
        )
      ).toBe(true);
    }
  );

  it('restores previous content and preserves the incoming update failure reason when updateSpec fails', async () => {
    const { core, outputs } = createCoreStub();
    const postman = createRollbackPostman({
      updateSpec: vi
        .fn()
        .mockRejectedValueOnce(new Error('incoming update rejected'))
        .mockResolvedValueOnce(undefined)
    });

    await expect(
      runExistingSpecBootstrap(postman, { core })
    ).rejects.toThrow('incoming update rejected');

    expect(postman.updateSpec).toHaveBeenNthCalledWith(
      1,
      'spec-existing',
      VALID_SPEC_31,
      'ws-existing'
    );
    expect(postman.updateSpec).toHaveBeenNthCalledWith(
      2,
      'spec-existing',
      PREVIOUS_SPEC_31,
      'ws-existing'
    );
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(outputs).toEqual({});
  });

  it('emits rollback failure with previous SHA-256 and original triggering stage', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { core, outputs } = createCoreStub();
      const postman = createRollbackPostman({
        tagCollection: vi.fn().mockRejectedValue(new Error('tag stage failed')),
        updateSpec: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValue(new Error('restore write failed'))
      });

      await expect(runExistingSpecBootstrap(postman, { core })).rejects.toThrow(
        /CONTRACT_SPEC_ROLLBACK_FAILED: .*after Tag Collections: tag stage failed.*sha256=[a-f0-9]{64}.*Rollback error: restore write failed/s
      );

      expect(postman.updateSpec).toHaveBeenCalledTimes(4);
      expect(outputs).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  it('retries rollback restore and then preserves the original downstream failure on success', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { core, outputs, warnings } = createCoreStub();
      const postman = createRollbackPostman({
        tagCollection: vi.fn().mockRejectedValue(new Error('tag retry trigger')),
        updateSpec: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('transient restore lock'))
          .mockResolvedValueOnce(undefined)
      });

      await expect(runExistingSpecBootstrap(postman, { core })).rejects.toThrow('tag retry trigger');

      expect(postman.updateSpec).toHaveBeenCalledTimes(3);
      expect(postman.updateSpec).toHaveBeenNthCalledWith(
        3,
        'spec-existing',
        PREVIOUS_SPEC_31,
        'ws-existing'
      );
      expect(outputs).toEqual({});
      expect(
        warnings.some((warning) =>
          warning.includes('Tag Collections: tag retry trigger')
          && warning.includes('sha256=')
        )
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  it('deletes a failed new spec upload and does not restore via updateSpec', async () => {
    const { core, outputs } = createCoreStub();
    const postman = createRollbackPostman({
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
      importV2Collection: vi.fn().mockRejectedValue(new Error('new upload import failed')),
      uploadSpec: vi.fn().mockResolvedValue('spec-new')
    });

    await expect(
      runBootstrap(createInputs(), {
        core,
        exec: createExecStub(),
        io: createIoStub(),
        postman,
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      })
    ).rejects.toThrow(/new upload import failed/);

    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-new',
      'core-payments',
      VALID_SPEC_31,
      '3.1'
    );
    expect(postman.deleteSpec).toHaveBeenCalledWith('spec-new');
    expect(postman.getSpecContent).not.toHaveBeenCalled();
    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(outputs).toEqual({});
  });

  it('does not delete an elected peer spec when a downstream stage fails', async () => {
    const { core, outputs } = createCoreStub();
    const uploadSpecWithOutcome = vi.fn().mockResolvedValue({
      specId: 'spec-peer',
      created: false
    });
    const postman = createRollbackPostman({
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
      importV2Collection: vi.fn().mockRejectedValue(new Error('peer import failed')),
      uploadSpec: vi.fn().mockRejectedValue(new Error('legacy uploadSpec must not be called')),
      uploadSpecWithOutcome
    });

    await expect(
      runBootstrap(createInputs(), {
        core,
        exec: createExecStub(),
        io: createIoStub(),
        postman,
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      })
    ).rejects.toThrow(/peer import failed/);

    expect(uploadSpecWithOutcome).toHaveBeenCalledWith(
      'ws-new',
      'core-payments',
      VALID_SPEC_31,
      '3.1'
    );
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.deleteSpec).not.toHaveBeenCalled();
    expect(outputs).toEqual({});
  });

  describe('Wave 3 multi-file orchestrator (R1/R3/R6)', () => {
    const ROOT_OAS = `openapi: 3.1.0
info:
  title: Multi
  version: 1.0.0
paths:
  /pets:
    post:
      summary: create pet
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: ./components/pet.yaml
      responses:
        '200':
          description: OK
`;
    const PET_V1 = `type: object
properties:
  name:
    type: string
    example: bundle-v1
required: [name]
`;
    const PET_V2 = `type: object
properties:
  name:
    type: string
    example: bundle-v2
required: [name]
`;

    function writeMultiFileFixture(dir: string, petContent = PET_V1): void {
      mkdirSync(join(dir, 'components'), { recursive: true });
      writeFileSync(join(dir, 'openapi.yaml'), ROOT_OAS);
      writeFileSync(join(dir, 'components/pet.yaml'), petContent);
    }

    function multiFilePriorSnapshot(petContent: string, rootPath = 'openapi.yaml') {
      const rootBody =
        rootPath === 'openapi.yaml'
          ? ROOT_OAS
          : ROOT_OAS; // same bytes; only the Spec Hub path key differs
      const bundle = createDefinitionBundle({
        rootPath,
        format: 'openapi-yaml',
        completeness: 'full',
        provenance: { source: 'spec-path', evidence: [] },
        files: [
          createDefinitionFile({
            path: rootPath,
            role: 'root',
            bytes: Buffer.from(rootBody, 'utf8')
          }),
          createDefinitionFile({
            path: 'components/pet.yaml',
            role: 'dependency',
            bytes: Buffer.from(petContent, 'utf8')
          })
        ]
      });
      return { bundle, snapshot: definitionBundleToSnapshot(bundle) };
    }

    it('R1: path escape fails before CLI, workspace, state, or Postman calls', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-escape-'));
      const writes: unknown[] = [];
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-x' }),
        uploadSpec: vi.fn().mockResolvedValue('spec-x'),
        uploadSpecBundle: vi.fn().mockResolvedValue({
          specId: 'spec-x',
          created: true,
          priorSnapshot: null,
          outcome: { status: 'ok', changed: true, priorSnapshot: { schemaVersion: 1, rootPath: 'x', format: 'openapi-yaml', files: [], digest: '' }, verifiedDigest: 'x' }
        })
      });
      const execStub = createExecStub();
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: '../outside.yaml',
                specUrl: '',
                workspaceId: undefined
              }),
              {
                core: createCoreStub().core,
                exec: execStub,
                io: createIoStub(),
                postman,
                resourcesState: {
                  read: () => null,
                  write: (state) => {
                    writes.push(state);
                  }
                },
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/CONTRACT_SPEC_PATH_ESCAPE/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(postman.createWorkspace).not.toHaveBeenCalled();
      expect(postman.uploadSpec).not.toHaveBeenCalled();
      expect(postman.uploadSpecBundle).not.toHaveBeenCalled();
      expect(execStub.exec).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
    });

    it('R1: absolute file:///outside OpenAPI ref fails before CLI, workspace, state, or Postman calls', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-abs-file-ref-'));
      mkdirSync(join(workspace, 'apis/svc/components'), { recursive: true });
      writeFileSync(
        join(workspace, 'apis/svc/openapi.yaml'),
        `openapi: 3.0.3
info: { title: T, version: 1.0.0 }
paths:
  /pets:
    get:
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: 'file:///outside/evil/components/pet.yaml'
`
      );
      writeFileSync(
        join(workspace, 'apis/svc/components/pet.yaml'),
        'type: object\nproperties:\n  name:\n    type: string\n'
      );
      const writes: unknown[] = [];
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-x' }),
        uploadSpec: vi.fn().mockResolvedValue('spec-x'),
        uploadSpecBundle: vi.fn()
      });
      const execStub = createExecStub();
      const { core, infos } = createCoreStub();
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: 'apis/svc/openapi.yaml',
                specUrl: '',
                workspaceId: undefined
              }),
              {
                core,
                exec: execStub,
                io: createIoStub(),
                postman,
                resourcesState: {
                  read: () => null,
                  write: (state) => {
                    writes.push(state);
                  }
                },
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/CONTRACT_DEFINITION_CLOSURE_INCOMPLETE/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(postman.createWorkspace).not.toHaveBeenCalled();
      expect(postman.uploadSpec).not.toHaveBeenCalled();
      expect(postman.uploadSpecBundle).not.toHaveBeenCalled();
      expect(execStub.exec).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
      expect(infos.join('\n')).not.toContain('/outside/evil');
    });

    it('R3: adjacent/symlinked grpc_service_config.json outside the bundle is never read or logged', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-grpc-cfg-'));
      const outside = mkdtempSync(join(tmpdir(), 'bootstrap-w3-grpc-cfg-outside-'));
      mkdirSync(join(workspace, 'apis/grpc'), { recursive: true });
      writeFileSync(
        join(workspace, 'apis/grpc/service.proto'),
        'syntax = "proto3";\npackage t;\nservice S { rpc G(M) returns (M); }\nmessage M { string a = 1; }\n'
      );
      writeFileSync(
        join(outside, 'grpc_service_config.json'),
        JSON.stringify({ methodConfig: [{ name: [{ service: 'leaked.Service' }], timeout: '99s' }] })
      );
      symlinkSync(join(outside, 'grpc_service_config.json'), join(workspace, 'apis/grpc/grpc_service_config.json'));

      const { core, infos } = createCoreStub();
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-grpc' }),
        createCollection: vi.fn().mockResolvedValue('col-grpc'),
        uploadSpec: vi.fn(),
        uploadSpecBundle: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          // Protocol bootstrap should succeed without consuming the symlinked sibling.
          await runBootstrap(
            createInputs({
              protocol: 'grpc',
              specPath: 'apis/grpc/service.proto',
              specUrl: '',
              workspaceId: 'ws-grpc',
              baselineCollectionId: undefined,
              smokeCollectionId: undefined,
              contractCollectionId: undefined
            }),
            {
              core,
              exec: createExecStub(),
              io: createIoStub(),
              postman: withContractHelpers(postman),
              ecClient: {
                createExtensibleCollection: vi.fn().mockResolvedValue('col-grpc'),
                populateFromTree: vi.fn().mockResolvedValue(undefined),
                getExtensibleCollection: vi.fn(),
                deleteExtensibleCollection: vi.fn(),
                listExtensibleCollectionItems: vi.fn().mockResolvedValue([]),
                configureTeamContext: vi.fn()
              },
              specFetcher: vi.fn<typeof fetch>()
            }
          );
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
      const logged = infos.join('\n');
      expect(logged).not.toContain(outside);
      expect(logged).not.toMatch(/Found gRPC service config at /);
      expect(logged).not.toContain('leaked.Service');
    });

    it('R3: regular adjacent grpc_service_config.json is never acquired, read, or logged', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-grpc-cfg-reg-'));
      mkdirSync(join(workspace, 'apis/grpc'), { recursive: true });
      writeFileSync(
        join(workspace, 'apis/grpc/service.proto'),
        'syntax = "proto3";\npackage t;\nservice S { rpc G(M) returns (M); }\nmessage M { string a = 1; }\n'
      );
      const marker = 'REGULAR_ADJACENT_GRPC_CFG_MARKER';
      const cfgPath = join(workspace, 'apis/grpc/grpc_service_config.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({ methodConfig: [{ name: [{ service: 'adjacent.Service' }], timeout: '99s' }], marker })
      );
      const before = statSync(cfgPath);

      const { core, infos } = createCoreStub();
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-grpc-reg' }),
        createCollection: vi.fn().mockResolvedValue('col-grpc-reg'),
        uploadSpec: vi.fn(),
        uploadSpecBundle: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          await runBootstrap(
            createInputs({
              protocol: 'grpc',
              specPath: 'apis/grpc/service.proto',
              specUrl: '',
              workspaceId: 'ws-grpc-reg',
              baselineCollectionId: undefined,
              smokeCollectionId: undefined,
              contractCollectionId: undefined
            }),
            {
              core,
              exec: createExecStub(),
              io: createIoStub(),
              postman: withContractHelpers(postman),
              ecClient: {
                createExtensibleCollection: vi.fn().mockResolvedValue('col-grpc-reg'),
                populateFromTree: vi.fn().mockResolvedValue(undefined),
                getExtensibleCollection: vi.fn(),
                deleteExtensibleCollection: vi.fn(),
                listExtensibleCollectionItems: vi.fn().mockResolvedValue([]),
                configureTeamContext: vi.fn()
              },
              specFetcher: vi.fn<typeof fetch>()
            }
          );
        });
        const after = statSync(cfgPath);
        expect(after.mtimeMs).toBe(before.mtimeMs);
        expect(after.size).toBe(before.size);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      const logged = infos.join('\n');
      expect(logged).not.toMatch(/Found gRPC service config/);
      expect(logged).not.toContain('adjacent.Service');
      expect(logged).not.toContain(marker);
    });

    it('R1: directory/symlink/count/size/encoding/inventory failures leave no Postman or state side effects', async () => {
      const cases: Array<{
        label: string;
        setup: (workspace: string) => void;
        inputs: Partial<ResolvedInputs>;
        pattern: RegExp;
      }> = [
        {
          label: 'directory root',
          setup: (workspace) => {
            mkdirSync(join(workspace, 'apis/svc'), { recursive: true });
          },
          inputs: { specPath: 'apis/svc', specUrl: '', workspaceId: undefined },
          pattern: /CONTRACT_SPEC_PATH_NOT_FILE/
        },
        {
          label: 'symlink root',
          setup: (workspace) => {
            mkdirSync(join(workspace, 'apis/svc'), { recursive: true });
            writeFileSync(join(workspace, 'apis/svc/target.yaml'), VALID_SPEC_31);
            symlinkSync(join(workspace, 'apis/svc/target.yaml'), join(workspace, 'apis/svc/linked.yaml'));
          },
          inputs: { specPath: 'apis/svc/linked.yaml', specUrl: '', workspaceId: undefined },
          pattern: /CONTRACT_SPEC_PATH_SYMLINK/
        },
        {
          label: 'oversize root',
          setup: (workspace) => {
            mkdirSync(join(workspace, 'apis/svc'), { recursive: true });
            writeFileSync(join(workspace, 'apis/svc/big.yaml'), Buffer.alloc(25 * 1024 * 1024 + 1, 0x61));
          },
          inputs: { specPath: 'apis/svc/big.yaml', specUrl: '', workspaceId: undefined },
          pattern: /CONTRACT_REF_SIZE_EXCEEDED/
        },
        {
          label: 'invalid UTF-8 root',
          setup: (workspace) => {
            mkdirSync(join(workspace, 'apis/svc'), { recursive: true });
            writeFileSync(join(workspace, 'apis/svc/bad.yaml'), Buffer.from([0xff, 0xfe, 0xfd]));
          },
          inputs: { specPath: 'apis/svc/bad.yaml', specUrl: '', workspaceId: undefined },
          pattern: /CONTRACT_DEFINITION_ENCODING_INVALID/
        },
        {
          label: 'invalid inventory JSON',
          setup: (workspace) => {
            mkdirSync(join(workspace, 'apis/svc'), { recursive: true });
            writeFileSync(join(workspace, 'apis/svc/openapi.yaml'), VALID_SPEC_31);
          },
          inputs: {
            specPath: 'apis/svc/openapi.yaml',
            specUrl: '',
            workspaceId: undefined,
            specFilesJson: '{'
          },
          pattern: /CONTRACT_DEFINITION_INVENTORY_INVALID/
        },
        {
          label: 'inventory over-count',
          setup: (workspace) => {
            mkdirSync(join(workspace, 'apis/many'), { recursive: true });
            writeFileSync(join(workspace, 'apis/many/openapi.yaml'), VALID_SPEC_31);
          },
          inputs: {
            specPath: 'apis/many/openapi.yaml',
            specUrl: '',
            workspaceId: undefined,
            specFilesJson: JSON.stringify({
              schemaVersion: 1,
              root: 'apis/many/openapi.yaml',
              format: 'openapi-json',
              completeness: 'full',
              provenance: { kind: 'provider', provider: 'aws' },
              files: Array.from({ length: 102 }, (_v, i) => ({
                path: i === 0 ? 'apis/many/openapi.yaml' : `apis/many/d${String(i).padStart(3, '0')}.yaml`,
                role: i === 0 ? 'root' : 'dependency',
                bytes: i === 0 ? Buffer.byteLength(VALID_SPEC_31, 'utf8') : 1,
                sha256: 'a'.repeat(64)
              })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
            })
          },
          pattern: /CONTRACT_REF_COUNT_EXCEEDED/
        }
      ];

      for (const testCase of cases) {
        const workspace = mkdtempSync(join(tmpdir(), `bootstrap-w3-${testCase.label.replace(/\s+/g, '-')}-`));
        const writes: unknown[] = [];
        const postman = createRollbackPostman({
          createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-x' }),
          uploadSpec: vi.fn().mockResolvedValue('spec-x'),
          uploadSpecBundle: vi.fn()
        });
        const execStub = createExecStub();
        try {
          testCase.setup(workspace);
          await withCwd(workspace, async () => {
            await expect(
              runBootstrap(createInputs(testCase.inputs), {
                core: createCoreStub().core,
                exec: execStub,
                io: createIoStub(),
                postman,
                resourcesState: {
                  read: () => null,
                  write: (state) => {
                    writes.push(state);
                  }
                },
                specFetcher: vi.fn<typeof fetch>()
              })
            ).rejects.toThrow(testCase.pattern);
          });
        } finally {
          rmSync(workspace, { recursive: true, force: true });
        }
        expect(postman.createWorkspace, testCase.label).not.toHaveBeenCalled();
        expect(postman.uploadSpec, testCase.label).not.toHaveBeenCalled();
        expect(postman.uploadSpecBundle, testCase.label).not.toHaveBeenCalled();
        expect(execStub.exec, testCase.label).not.toHaveBeenCalled();
        expect(writes, testCase.label).toHaveLength(0);
      }
    });

    it('R1: local protobuf transitive companions are acquired before bootstrap side effects', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-proto-'));
      mkdirSync(join(workspace, 'apis/grpc'), { recursive: true });
      writeFileSync(
        join(workspace, 'apis/grpc/types.proto'),
        'syntax = "proto3";\npackage t;\nmessage M { string a = 1; }\n'
      );
      writeFileSync(
        join(workspace, 'apis/grpc/service.proto'),
        'syntax = "proto3";\npackage t;\nimport "types.proto";\nservice S { rpc G(M) returns (M); }\n'
      );
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-proto' }),
        uploadSpec: vi.fn(),
        uploadSpecBundle: vi.fn()
      });
      const { acquireDefinitionBundle } = await import('../src/lib/spec/acquire-definition-bundle.js');
      const bundle = await acquireDefinitionBundle({
        workspaceRoot: workspace,
        specPath: 'apis/grpc/service.proto'
      });
      expect([...bundle.files.keys()].sort()).toEqual(['service.proto', 'types.proto']);

      try {
        await withCwd(workspace, async () => {
          // Missing companion must fail before workspace creation.
          rmSync(join(workspace, 'apis/grpc/types.proto'));
          await expect(
            runBootstrap(
              createInputs({
                protocol: 'grpc',
                specPath: 'apis/grpc/service.proto',
                specUrl: '',
                workspaceId: undefined
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman,
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/CONTRACT_DEFINITION_CLOSURE_INCOMPLETE/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(postman.createWorkspace).not.toHaveBeenCalled();
    });

    it('R3: MCP multi-file inventory fails before workspace creation', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-mcp-'));
      mkdirSync(join(workspace, 'mcp'), { recursive: true });
      writeFileSync(
        join(workspace, 'mcp/server.json'),
        JSON.stringify({
          name: 'demo',
          version: '1.0.0',
          remotes: [{ type: 'sse', url: 'https://example.test/sse' }]
        })
      );
      writeFileSync(join(workspace, 'mcp/extra.json'), '{}');
      const serverBytes = readFileSync(join(workspace, 'mcp/server.json'));
      const extraBytes = readFileSync(join(workspace, 'mcp/extra.json'));
      const inventory = {
        schemaVersion: 1,
        root: 'mcp/server.json',
        format: 'mcp-json',
        completeness: 'full',
        provenance: { kind: 'provider', provider: 'aws' },
        files: [
          {
            path: 'mcp/extra.json',
            role: 'dependency',
            bytes: extraBytes.byteLength,
            sha256: createNodeHash('sha256').update(extraBytes).digest('hex')
          },
          {
            path: 'mcp/server.json',
            role: 'root',
            bytes: serverBytes.byteLength,
            sha256: createNodeHash('sha256').update(serverBytes).digest('hex')
          }
        ]
      };

      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-mcp' })
      });
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                protocol: 'auto',
                specPath: 'mcp/server.json',
                specUrl: '',
                specFilesJson: JSON.stringify(inventory)
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman,
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/CONTRACT_MCP_MULTIFILE_UNSUPPORTED/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(postman.createWorkspace).not.toHaveBeenCalled();
    });

    it('R6: changed companion defeats full-set no-op and calls reconcileSpecBundle', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-companion-'));
      writeMultiFileFixture(workspace, PET_V2);
      const prior = multiFilePriorSnapshot(PET_V1);
      const target = multiFilePriorSnapshot(PET_V2);
      const reconcileSpecBundle = vi.fn().mockResolvedValue({
        status: 'ok',
        changed: true,
        priorSnapshot: prior.snapshot,
        verifiedDigest: target.bundle.digest
      });
      const getSpecBundle = vi.fn().mockResolvedValue(prior.bundle);
      const postman = createRollbackPostman({
        getSpecBundle,
        reconcileSpecBundle,
        uploadSpec: vi.fn(),
        updateSpec: vi.fn()
      });
      const { outputs } = createCoreStub();
      try {
        await withCwd(workspace, async () => {
          const result = await runBootstrap(
            createInputs({
              specPath: 'openapi.yaml',
              specUrl: '',
              specId: 'spec-multi',
              workspaceId: 'ws-existing',
              baselineCollectionId: 'col-b',
              smokeCollectionId: 'col-s',
              contractCollectionId: 'col-c',
              collectionSyncMode: 'refresh'
            }),
            {
              core: createCoreStub().core,
              exec: createExecStub(),
              io: createIoStub(),
              internalIntegration: createRollbackIntegration(),
              postman: withContractHelpers(postman),
              specFetcher: vi.fn<typeof fetch>()
            }
          );
          outputs['spec-content-changed'] = result['spec-content-changed'] || '';
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(reconcileSpecBundle).toHaveBeenCalled();
      expect(postman.updateSpec).not.toHaveBeenCalled();
      expect(outputs['spec-content-changed']).toBe('true');
    });

    it('R6: removed companion reaches reconcileSpecBundle with a smaller target set', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-stale-'));
      writeMultiFileFixture(workspace, PET_V1);
      const ERROR_V1 = `type: object
properties:
  code:
    type: string
`;
      const priorWithExtra = createDefinitionBundle({
        rootPath: 'openapi.yaml',
        format: 'openapi-yaml',
        completeness: 'full',
        provenance: { source: 'spec-path', evidence: [] },
        files: [
          createDefinitionFile({
            path: 'openapi.yaml',
            role: 'root',
            bytes: Buffer.from(ROOT_OAS, 'utf8')
          }),
          createDefinitionFile({
            path: 'components/error.yaml',
            role: 'dependency',
            bytes: Buffer.from(ERROR_V1, 'utf8')
          }),
          createDefinitionFile({
            path: 'components/pet.yaml',
            role: 'dependency',
            bytes: Buffer.from(PET_V1, 'utf8')
          })
        ]
      });
      const priorSnapshot = definitionBundleToSnapshot(priorWithExtra);
      const reconcileSpecBundle = vi.fn().mockImplementation(async (_id: string, target: { files: Map<string, unknown>; digest: string }) => ({
        status: 'ok',
        changed: true,
        priorSnapshot,
        verifiedDigest: target.digest
      }));
      const postman = createRollbackPostman({
        getSpecBundle: vi.fn().mockResolvedValue(priorWithExtra),
        reconcileSpecBundle,
        updateSpec: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          await runBootstrap(
            createInputs({
              specPath: 'openapi.yaml',
              specUrl: '',
              specId: 'spec-multi',
              workspaceId: 'ws-existing',
              baselineCollectionId: 'col-b',
              smokeCollectionId: 'col-s',
              contractCollectionId: 'col-c',
              collectionSyncMode: 'refresh'
            }),
            {
              core: createCoreStub().core,
              exec: createExecStub(),
              io: createIoStub(),
              internalIntegration: createRollbackIntegration(),
              postman: withContractHelpers(postman),
              specFetcher: vi.fn<typeof fetch>()
            }
          );
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(reconcileSpecBundle).toHaveBeenCalled();
      const target = reconcileSpecBundle.mock.calls[0]![1] as { files: Map<string, unknown> };
      expect(target.files.has('components/pet.yaml')).toBe(true);
      expect(target.files.has('components/error.yaml')).toBe(false);
      expect(postman.updateSpec).not.toHaveBeenCalled();
    });

    it('R6: identical full set skips mutation and generation', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-noop-'));
      writeMultiFileFixture(workspace, PET_V1);
      const prior = multiFilePriorSnapshot(PET_V1);
      // Upload bundle may differ after normalize/branch marker — force digest match via reconcile returning unchanged.
      const reconcileSpecBundle = vi.fn().mockImplementation(async (_id: string, target: { digest: string }) => ({
        status: 'ok',
        changed: false,
        priorSnapshot: { ...prior.snapshot, digest: target.digest },
        verifiedDigest: target.digest
      }));
      const getSpecBundle = vi.fn().mockImplementation(async () => {
        // Return a prior whose digest will be compared after upload bundle build;
        // preflight uses this for version check. Root must parse as OAS 3.1.
        return prior.bundle;
      });
      const postman = createRollbackPostman({
        getSpecBundle,
        reconcileSpecBundle,
        generateCollection: vi.fn(),
        updateSpec: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          const result = await runBootstrap(
            createInputs({
              specPath: 'openapi.yaml',
              specUrl: '',
              specId: 'spec-multi',
              workspaceId: 'ws-existing',
              baselineCollectionId: 'col-b',
              smokeCollectionId: 'col-s',
              contractCollectionId: 'col-c',
              collectionSyncMode: 'refresh'
            }),
            {
              core: createCoreStub().core,
              exec: createExecStub(),
              io: createIoStub(),
              postman: withContractHelpers(postman),
              specFetcher: vi.fn<typeof fetch>()
            }
          );
          expect(result['spec-content-changed']).toBe('false');
          expect(postman.generateCollection).not.toHaveBeenCalled();
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(reconcileSpecBundle).toHaveBeenCalled();
      expect(postman.updateSpec).not.toHaveBeenCalled();
    });

    it('R6: full-set rollback restores prior snapshot after generation failure', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-rollback-'));
      writeMultiFileFixture(workspace, PET_V2);
      const prior = multiFilePriorSnapshot(PET_V1);
      const target = multiFilePriorSnapshot(PET_V2);
      const restoreSpecBundle = vi.fn().mockResolvedValue({
        status: 'ok',
        changed: true,
        priorSnapshot: prior.snapshot,
        verifiedDigest: prior.snapshot.digest
      });
      const postman = createRollbackPostman({
        getSpecBundle: vi.fn().mockResolvedValue(prior.bundle),
        reconcileSpecBundle: vi.fn().mockResolvedValue({
          status: 'ok',
          changed: true,
          priorSnapshot: prior.snapshot,
          verifiedDigest: target.bundle.digest
        }),
        restoreSpecBundle,
        importV2Collection: vi.fn().mockRejectedValue(new Error('import refused')),
        updateSpec: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: 'openapi.yaml',
                specUrl: '',
                specId: 'spec-multi',
                workspaceId: 'ws-existing'
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman: withContractHelpers(postman),
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/import refused/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(restoreSpecBundle).toHaveBeenCalledWith('spec-multi', prior.snapshot);
      expect(postman.updateSpec).not.toHaveBeenCalled();
    });

    it('R6: failed new multi-file create deletes the whole spec and defers state', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-newfail-'));
      writeMultiFileFixture(workspace, PET_V1);
      const writes: Array<Record<string, unknown>> = [];
      const emptyPrior = {
        schemaVersion: 1 as const,
        rootPath: 'openapi.yaml',
        format: 'openapi-yaml' as const,
        files: [],
        digest: ''
      };
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
        uploadSpecBundle: vi.fn().mockResolvedValue({
          specId: 'spec-new-multi',
          created: true,
          priorSnapshot: emptyPrior,
          outcome: {
            status: 'ok',
            changed: true,
            priorSnapshot: emptyPrior,
            verifiedDigest: 'abc'
          }
        }),
        importV2Collection: vi.fn().mockRejectedValue(new Error('new multi import failed')),
        deleteSpec: vi.fn().mockResolvedValue(undefined)
      });
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: 'openapi.yaml',
                specUrl: '',
                workspaceId: undefined
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman: withContractHelpers(postman),
                resourcesState: {
                  read: () => null,
                  write: (state) => {
                    writes.push(state as Record<string, unknown>);
                  }
                },
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/new multi import failed/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(postman.deleteSpec).toHaveBeenCalledWith('spec-new-multi');
      expect(postman.uploadSpec).not.toHaveBeenCalled();
      // Workspace-only writes may occur; no persisted spec-id after failure.
      for (const state of writes) {
        const specs = (state as { cloudResources?: { specs?: Record<string, string> } }).cloudResources?.specs;
        if (specs) {
          expect(Object.values(specs)).not.toContain('spec-new-multi');
        }
      }
    });

    it('R6: new-spec cleanup treats deleteSpec 404 as success and preserves generation error', async () => {
      // Live dual-preview race: peer election deletes our loser while generation
      // is in flight; cleanup DELETE then 404s and must not wrap as ROLLBACK_FAILED.
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-del404-'));
      writeMultiFileFixture(workspace, PET_V1);
      const emptyPrior = {
        schemaVersion: 1 as const,
        rootPath: 'openapi.yaml',
        format: 'openapi-yaml' as const,
        files: [],
        digest: ''
      };
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
        uploadSpecBundle: vi.fn().mockResolvedValue({
          specId: 'spec-loser',
          created: true,
          priorSnapshot: emptyPrior,
          outcome: {
            status: 'ok',
            changed: true,
            priorSnapshot: emptyPrior,
            verifiedDigest: 'abc'
          }
        }),
        importV2Collection: vi.fn().mockRejectedValue(new Error('import 403 after peer deleted loser')),
        deleteSpec: vi.fn().mockRejectedValue(
          new HttpError({
            method: 'DELETE',
            url: '/specifications/spec-loser',
            status: 404,
            statusText: 'Not Found',
            responseBody: '{"error":{"name":"notFound"}}'
          })
        )
      });
      let caught: unknown;
      try {
        await withCwd(workspace, async () => {
          try {
            await runBootstrap(
              createInputs({
                specPath: 'openapi.yaml',
                specUrl: '',
                workspaceId: undefined
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman: withContractHelpers(postman),
                specFetcher: vi.fn<typeof fetch>()
              }
            );
          } catch (error) {
            caught = error;
          }
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('import 403 after peer deleted loser');
      expect((caught as Error).message).not.toContain('CONTRACT_SPEC_ROLLBACK_FAILED');
      expect(postman.deleteSpec).toHaveBeenCalledWith('spec-loser');
    });

    it('R6: kill switch blocks multi-file before Spec Hub mutation', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-kill-'));
      writeMultiFileFixture(workspace, PET_V1);
      const previous = process.env.POSTMAN_MULTI_FILE_SPEC_SYNC;
      process.env.POSTMAN_MULTI_FILE_SPEC_SYNC = 'off';
      const postman = createRollbackPostman({
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-k' }),
        uploadSpecBundle: vi.fn(),
        reconcileSpecBundle: vi.fn(),
        uploadSpec: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: 'openapi.yaml',
                specUrl: '',
                workspaceId: 'ws-existing'
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman: withContractHelpers(postman),
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/CONTRACT_MULTI_FILE_SPEC_SYNC_DISABLED/);
        });
      } finally {
        if (previous === undefined) delete process.env.POSTMAN_MULTI_FILE_SPEC_SYNC;
        else process.env.POSTMAN_MULTI_FILE_SPEC_SYNC = previous;
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(postman.uploadSpecBundle).not.toHaveBeenCalled();
      expect(postman.reconcileSpecBundle).not.toHaveBeenCalled();
      expect(postman.uploadSpec).not.toHaveBeenCalled();
    });

    it('R6: root path change fails before mutation and instructs clear spec-id', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-root-'));
      writeMultiFileFixture(workspace, PET_V1);
      const cloudPrior = multiFilePriorSnapshot(PET_V1, 'index.yaml');
      const reconcileSpecBundle = vi.fn().mockRejectedValue(
        new Error(
          'CONTRACT_SPEC_ROOT_PATH_CHANGE_UNSUPPORTED: Spec Hub root path index.yaml cannot change to openapi.yaml; clear spec-id to create a fresh spec'
        )
      );
      const postman = createRollbackPostman({
        getSpecBundle: vi.fn().mockResolvedValue(cloudPrior.bundle),
        reconcileSpecBundle,
        updateSpec: vi.fn(),
        uploadSpecBundle: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: 'openapi.yaml',
                specUrl: '',
                specId: 'spec-multi',
                workspaceId: 'ws-existing'
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman: withContractHelpers(postman),
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/CONTRACT_SPEC_ROOT_PATH_CHANGE_UNSUPPORTED.*clear spec-id/s);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      expect(reconcileSpecBundle).toHaveBeenCalled();
      expect(postman.updateSpec).not.toHaveBeenCalled();
      expect(postman.uploadSpecBundle).not.toHaveBeenCalled();
    });

    it('R6: state waits for generation — failed update does not persist spec-id', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'bootstrap-w3-defer-'));
      writeMultiFileFixture(workspace, PET_V2);
      const prior = multiFilePriorSnapshot(PET_V1);
      const target = multiFilePriorSnapshot(PET_V2);
      const writes: Array<Record<string, unknown>> = [];
      const postman = createRollbackPostman({
        getSpecBundle: vi.fn().mockResolvedValue(prior.bundle),
        reconcileSpecBundle: vi.fn().mockResolvedValue({
          status: 'ok',
          changed: true,
          priorSnapshot: prior.snapshot,
          verifiedDigest: target.bundle.digest
        }),
        restoreSpecBundle: vi.fn().mockResolvedValue({
          status: 'ok',
          changed: true,
          priorSnapshot: prior.snapshot,
          verifiedDigest: prior.snapshot.digest
        }),
        importV2Collection: vi.fn().mockRejectedValue(new Error('import boom')),
        updateSpec: vi.fn()
      });
      try {
        await withCwd(workspace, async () => {
          await expect(
            runBootstrap(
              createInputs({
                specPath: 'openapi.yaml',
                specUrl: '',
                specId: 'spec-multi',
                workspaceId: 'ws-existing'
              }),
              {
                core: createCoreStub().core,
                exec: createExecStub(),
                io: createIoStub(),
                postman: withContractHelpers(postman),
                resourcesState: {
                  read: () => ({ workspace: { id: 'ws-existing' } }),
                  write: (state) => {
                    writes.push(JSON.parse(JSON.stringify(state)) as Record<string, unknown>);
                  }
                },
                specFetcher: vi.fn<typeof fetch>()
              }
            )
          ).rejects.toThrow(/import boom/);
        });
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      for (const state of writes) {
        const specs = (state as { cloudResources?: { specs?: Record<string, string> } }).cloudResources?.specs;
        expect(specs?.['../openapi.yaml'] ?? specs?.['openapi.yaml']).toBeUndefined();
      }
    });
  });

  it('validates normalized spec structure before upload or update', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn(),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn(),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn()
    };

    await expect(
      runBootstrap(createInputs(), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response('info:\n  title: Missing version\n', { status: 200 })
        )
      })
    ).rejects.toThrow('Dynamic contract tests require OpenAPI 3.0 or 3.1 (missing openapi)');

    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.updateSpec).not.toHaveBeenCalled();
  });

  it('uses production safe fetch preflight and rejects unsafe spec URLs before Postman mutations', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn(),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn(),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn(),
      getTeams: vi.fn(),
      getSpecContent: vi.fn(),
      getWorkspaceGitRepoUrl: vi.fn(),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn(),
      inviteRequesterToWorkspace: vi.fn(),
      tagCollection: vi.fn(),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn(),
      deleteCollection: vi.fn(),
      getCollection: vi.fn(),
      updateCollection: vi.fn()
    };
    const internalIntegration = {
      assignWorkspaceToGovernanceGroup: vi.fn(),
      configureTeamContext: vi.fn(),
      linkCollectionsToSpecification: vi.fn(),
      syncCollection: vi.fn()
    };

    await expect(
      runBootstrap(createInputs({ specUrl: 'https://2130706433/openapi.yaml' }), {
        core,
        exec: execStub,
        io: ioStub,
        internalIntegration,
        postman,
        specFetcher: fetch
      })
    ).rejects.toThrow('CONTRACT_SPEC_FETCH_BLOCKED');

    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.getCollection).not.toHaveBeenCalled();
    expect(postman.updateCollection).not.toHaveBeenCalled();
    expect(postman.deleteCollection).not.toHaveBeenCalled();
    expect(postman.injectTests).not.toHaveBeenCalled();
    expect(postman.tagCollection).not.toHaveBeenCalled();
    expect(internalIntegration.assignWorkspaceToGovernanceGroup).not.toHaveBeenCalled();
    expect(internalIntegration.linkCollectionsToSpecification).not.toHaveBeenCalled();
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
  });

  it('rejects collection ID collisions before collection generation or tagging', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn(),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn(),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn()
    };

    await expect(runBootstrap(createInputs({
      workspaceId: 'ws-existing',
      specId: 'spec-existing',
      baselineCollectionId: 'col-shared',
      smokeCollectionId: 'col-shared',
      contractCollectionId: 'col-contract-existing'
    }), {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(VALID_SPEC_31, { status: 200 })
      )
    })).rejects.toThrow('CONTRACT_COLLECTION_ID_COLLISION');

    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.injectTests).not.toHaveBeenCalled();
    expect(postman.tagCollection).not.toHaveBeenCalled();
  });

  it('rejects missing previous spec content before updating an existing Spec Hub spec', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn(),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn(),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn(),
      getTeams: vi.fn(),
      getSpecContent: vi.fn().mockResolvedValue(undefined),
      getWorkspaceGitRepoUrl: vi.fn(),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn(),
      inviteRequesterToWorkspace: vi.fn(),
      tagCollection: vi.fn(),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn()
    };

    await expect(
      runBootstrap(createInputs({ workspaceId: 'ws-existing', specId: 'spec-existing' }), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      })
    ).rejects.toThrow('Unable to verify existing Spec Hub OpenAPI version for spec-id spec-existing');

    expect(postman.getSpecContent).toHaveBeenCalledWith('spec-existing');
    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
  });

  it('rejects existing Spec Hub OpenAPI version mismatches before update', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn(),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn(),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn(),
      getTeams: vi.fn(),
      getSpecContent: vi.fn().mockResolvedValue(`openapi: 3.0.3
info:
  title: Previous
  version: 1.0.0
paths:
  /payments:
    get:
      responses:
        '200': { description: OK }
`),
      getWorkspaceGitRepoUrl: vi.fn(),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn(),
      inviteRequesterToWorkspace: vi.fn(),
      tagCollection: vi.fn(),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn()
    };

    await expect(
      runBootstrap(createInputs({ workspaceId: 'ws-existing', specId: 'spec-existing' }), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      })
    ).rejects.toThrow('Existing Spec Hub spec version 3.0 cannot be updated with OpenAPI 3.1 content');

    expect(postman.getSpecContent).toHaveBeenCalledWith('spec-existing');
    expect(postman.updateSpec).not.toHaveBeenCalled();
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
  });

  it('warns when a reused workspace is not team-visible', async () => {
    const { core, warnings } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('personal'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    await runBootstrap(
      createInputs({
        workspaceId: 'ws-existing',
        specId: 'spec-existing',
        baselineCollectionId: 'col-baseline-existing',
        smokeCollectionId: 'col-smoke-existing',
        contractCollectionId: 'col-contract-existing',
        collectionSyncMode: 'version',
        releaseLabel: 'v1'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(postman.getWorkspaceVisibility).toHaveBeenCalledWith('ws-existing');
    expect(
      warnings.some(
        (warning) =>
          warning.includes("visibility 'personal'") && warning.includes('API Catalog')
      ),
      `expected personal-visibility warning, got: ${warnings.join(' | ')}`
    ).toBe(true);
  });

  it('reuses existing workspace and spec ids in version mode while importing fresh versioned collections', async () => {
    const { core, infos, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const wrapped = withContractHelpers(postman);
    const result = await runBootstrap(
      createInputs({
        workspaceId: 'ws-existing',
        specId: 'spec-existing',
        baselineCollectionId: 'col-baseline-existing',
        smokeCollectionId: 'col-smoke-existing',
        contractCollectionId: 'col-contract-existing',
        collectionSyncMode: 'version',
        releaseLabel: 'v1'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: wrapped,
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(
      (wrapped as unknown as { importV2Collection: ReturnType<typeof vi.fn> }).importV2Collection
    ).toHaveBeenCalledTimes(3);
    expect(
      (wrapped as unknown as { deepUpdateV2Collection: ReturnType<typeof vi.fn> }).deepUpdateV2Collection
    ).not.toHaveBeenCalled();
    expect(postman.updateSpec).toHaveBeenCalledWith('spec-existing', VALID_SPEC_31, 'ws-existing');
    expect(result).toMatchObject({
      'workspace-id': 'ws-existing',
      'spec-id': 'spec-existing',
      'baseline-collection-id': 'col-baseline-generated',
      'smoke-collection-id': 'col-smoke-generated',
      'contract-collection-id': 'col-contract-generated'
    });
    expect(outputs['collections-json']).toBe(
      JSON.stringify({
        baseline: 'col-baseline-generated',
        contract: 'col-contract-generated',
        smoke: 'col-smoke-generated'
      })
    );
    expect(infos).toContain('Using existing workspace: ws-existing');
  });

  it('sanitizes spec URLs before writing existing-spec update logs', async () => {
    const { core, infos } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      getCollection: vi.fn().mockResolvedValue(createGeneratedContractCollection()),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn(),
      updateCollection: vi.fn().mockResolvedValue(undefined),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    await runBootstrap(
      createInputs({
        workspaceId: 'ws-existing',
        specId: 'spec-existing',
        baselineCollectionId: 'col-baseline-existing',
        smokeCollectionId: 'col-smoke-existing',
        contractCollectionId: 'col-contract-existing',
        collectionSyncMode: 'version',
        releaseLabel: 'v1',
        specUrl: 'https://user:pass@example.test/openapi.yaml?token=secret#frag'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    const infoLog = infos.join('\n');
    expect(infoLog).toContain('Updating existing spec spec-existing from https://example.test/openapi.yaml');
    expect(infoLog).not.toContain('user:pass');
    expect(infoLog).not.toContain('token=secret');
    expect(infoLog).not.toContain('#frag');
  });

  it('refresh mode deep-updates collections in place when ids already exist', async () => {
    const { core } = createCoreStub();
    const postman = createRollbackPostman();
    const internalIntegration = createRollbackIntegration();

    const result = await runExistingSpecBootstrap(postman, {
      core,
      internalIntegration,
      inputs: {
        baselineCollectionId: 'col-baseline-existing',
        smokeCollectionId: 'col-smoke-existing',
        contractCollectionId: 'col-contract-existing',
        collectionSyncMode: 'refresh'
      }
    });

    // Deep-update preserves each collection UID; no Spec Hub sync/generate/inject.
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.importV2Collection).not.toHaveBeenCalled();
    expect(postman.deleteCollection).not.toHaveBeenCalled();
    expect(postman.deepUpdateV2Collection).toHaveBeenCalledTimes(3);
    expect(postman.deepUpdateV2Collection).toHaveBeenCalledWith(
      'col-baseline-existing',
      expect.any(Object),
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
    expect(postman.injectContractTests).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      'baseline-collection-id': 'col-baseline-existing',
      'smoke-collection-id': 'col-smoke-existing',
      'contract-collection-id': 'col-contract-existing'
    });
  });

  it('refresh mode imports fresh collections when no tracked ids exist', async () => {
    const { core } = createCoreStub();
    const importedIds = ['col-baseline-new', 'col-smoke-new', 'col-contract-new'];
    const postman = createRollbackPostman({
      importV2Collection: vi.fn().mockImplementation(async () => {
        const id = importedIds.shift() || 'col-fallback';
        return {
          collectionId: id,
          journaledRootIds: [id],
          deleteVerifiedCleanup: vi.fn().mockResolvedValue(undefined)
        };
      })
    });
    const internalIntegration = createRollbackIntegration();

    const result = await runExistingSpecBootstrap(postman, {
      core,
      internalIntegration,
      inputs: { collectionSyncMode: 'refresh' }
    });

    expect(postman.importV2Collection).toHaveBeenCalledTimes(3);
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.deleteCollection).not.toHaveBeenCalled();
    expect(postman.injectContractTests).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      'baseline-collection-id': 'col-baseline-new',
      'smoke-collection-id': 'col-smoke-new',
      'contract-collection-id': 'col-contract-new'
    });
  });

  it('refresh mode fails closed without replacement IDs when deep-update fails (Q6)', async () => {
    const { core } = createCoreStub();
    const deepUpdateV2Collection = vi
      .fn()
      .mockRejectedValueOnce(new Error('deep update refused'))
      .mockImplementation(async (collectionUid: string) => collectionUid);
    const postman = createRollbackPostman({
      deepUpdateV2Collection
    });
    const internalIntegration = createRollbackIntegration();

    await expect(
      runExistingSpecBootstrap(postman, {
        core,
        internalIntegration,
        inputs: {
          baselineCollectionId: 'col-baseline-stale',
          smokeCollectionId: 'col-smoke-stale',
          contractCollectionId: 'col-contract-stale',
          collectionSyncMode: 'refresh'
        }
      })
    ).rejects.toThrow(/LOCAL_OPENAPI_ORCHESTRATION_FAILED: stage=(deep-update|cloud-collection-write)/);

    expect(postman.importV2Collection).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(internalIntegration.linkCollectionsToSpecification).not.toHaveBeenCalled();
    expect(deepUpdateV2Collection).toHaveBeenCalledTimes(4);
    expect(deepUpdateV2Collection).toHaveBeenNthCalledWith(
      3,
      'col-baseline-stale',
      {
        info: {
          _postman_id: 'col-baseline-stale',
          name: 'col-baseline-stale',
          schema: COLLECTION_SCHEMA
        },
        item: []
      },
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(deepUpdateV2Collection).toHaveBeenNthCalledWith(
      4,
      'col-smoke-stale',
      expect.objectContaining({ info: expect.objectContaining({ _postman_id: 'col-smoke-stale' }) }),
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
  });

  it('rejects collection ID collisions after import before tagging or linking', async () => {
    const { core } = createCoreStub();
    const importedPayloads: Record<string, unknown>[] = [];
    const postman = createRollbackPostman({
      importV2Collection: vi.fn(async (_workspaceId: string, collection: unknown) => {
        importedPayloads.push(trackedCollection(collection, 'col-shared'));
        return {
          collectionId: 'col-shared',
          journaledRootIds: ['col-shared'],
          deleteVerifiedCleanup: vi.fn().mockResolvedValue(undefined)
        };
      }),
      // Preserve exact per-role final proof so the intended downstream identity
      // collision, not a fixture-induced digest mismatch, remains the failure.
      exportV2Collection: vi.fn(async () => importedPayloads.shift()!)
    });
    const internalIntegration = createRollbackIntegration();

    await expect(
      runExistingSpecBootstrap(postman, {
        core,
        internalIntegration,
        inputs: { collectionSyncMode: 'refresh' }
      })
    ).rejects.toThrow('CONTRACT_COLLECTION_ID_COLLISION');

    expect(postman.tagCollection).not.toHaveBeenCalled();
    expect(internalIntegration.linkCollectionsToSpecification).not.toHaveBeenCalled();
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
  });

  it('records completed tag side effects when a later tag fails', async () => {
    const { core, warnings } = createCoreStub();
    const postman = createRollbackPostman({
      importV2Collection: vi
        .fn()
        .mockImplementation(async (_workspaceId: string, _collection: unknown, finalName: string) => {
          const id = finalName.includes('[Contract]')
            ? 'col-contract-generated'
            : finalName.includes('[Smoke]')
              ? 'col-smoke-generated'
              : 'col-baseline\u2028generated';
          return {
            collectionId: id,
            journaledRootIds: [id],
            deleteVerifiedCleanup: vi.fn().mockResolvedValue(undefined)
          };
        }),
      tagCollection: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('smoke tag rejected'))
    });

    await expect(
      runExistingSpecBootstrap(postman, { core })
    ).rejects.toThrow('smoke tag rejected');

    expect(postman.tagCollection).toHaveBeenCalledTimes(2);
    const sideEffectWarning = warnings.find(
      (warning) =>
        warning.includes('Completed external side effects before failure')
        && warning.includes('tagCollection(col-baseline generated, generated-docs)')
    );
    expect(sideEffectWarning).toBeDefined();
    expect(sideEffectWarning).toContain('cause: smoke tag rejected');
    expect(sideEffectWarning).toContain('Remediation: inspect and reconcile');
    expect(sideEffectWarning).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it('records completed link side effects when later tag fails after readback', async () => {
    const { core, warnings } = createCoreStub();
    const postman = createRollbackPostman({
      tagCollection: vi.fn().mockRejectedValue(new Error('tag after link failed'))
    });
    const internalIntegration = createRollbackIntegration();

    const priorState = {
      workspace: { id: 'ws-existing' },
      cloudResources: {
        specs: { 'spec-url:https://example.test/openapi.yaml': 'spec-prior' },
        collections: { '../postman/collections/prior': 'col-prior' }
      }
    };
    const writes: Array<Record<string, unknown>> = [];
    await expect(
      runExistingSpecBootstrap(postman, {
        core,
        internalIntegration,
        resourcesState: {
          read: () => structuredClone(priorState),
          write: (state) => writes.push(structuredClone(state) as Record<string, unknown>)
        }
      })
    ).rejects.toThrow('tag after link failed');

    expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalledTimes(1);
    expect(internalIntegration.settleSpecificationCollectionRelations).toHaveBeenCalledTimes(1);
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
    const sideEffectWarning = warnings.find(
      (warning) =>
        warning.includes('Completed external side effects before failure')
        && warning.includes('linkCollectionsToSpecification(spec-existing: col-baseline-generated, col-smoke-generated, col-contract-generated; syncExamples=true)')
    );
    expect(sideEffectWarning).toBeDefined();
    expect(sideEffectWarning).toContain('cause: tag after link failed');
    expect(sideEffectWarning).toContain('Remediation: inspect and reconcile');
    expect(sideEffectWarning).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(writes).not.toHaveLength(0);
    for (const state of writes) {
      expect(state).toEqual(priorState);
    }
  });

  it('version mode reuses the current ref resources.yaml mappings instead of a release manifest', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    mkdirSync('.postman', { recursive: true });
    writeFileSync(
      '.postman/resources.yaml',
      stringifyYaml({
        workspace: { id: 'ws-existing' },
        cloudResources: {
          specs: { 'spec-url:https://example.test/openapi.yaml#release=release-v1.1.1': 'spec-v111' },
          collections: {
            '../postman/collections/core-payments release-v1.1.1': 'col-baseline-v111',
            '../postman/collections/[Smoke] core-payments release-v1.1.1': 'col-smoke-v111',
            '../postman/collections/[Contract] core-payments release-v1.1.1': 'col-contract-v111'
          }
        }
      })
    );
    const result = await runBootstrap(
      createInputs({
        workspaceId: 'ws-existing',
        collectionSyncMode: 'version',
        specSyncMode: 'version',
        releaseLabel: 'release/v1.1.1',
        githubRefName: 'release/v1.1.1',
        githubSha: 'deadbeef'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(postman.updateSpec).toHaveBeenCalledWith(
      'spec-v111',
      VALID_SPEC_31,
      'ws-existing'
    );
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(result['spec-id']).toBe('spec-v111');
    expect(result['baseline-collection-id']).toBe('col-baseline-generated');
    expect(result['smoke-collection-id']).toBe('col-smoke-generated');
    expect(result['contract-collection-id']).toBe('col-contract-generated');
  });

  it('version mode does not persist asset identifiers to repository variables', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi
        .fn()
        .mockResolvedValueOnce('col-baseline-v111')
        .mockResolvedValueOnce('col-smoke-v111')
        .mockResolvedValueOnce('col-contract-v111'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-v111'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    await runBootstrap(
      createInputs({
        workspaceId: 'ws-existing',
        collectionSyncMode: 'version',
        specSyncMode: 'version',
        releaseLabel: 'v1.1.1',
        githubRefName: 'v1.1.1'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );
  });

  it("version mode doesn't fall back to singleton current spec uid", async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi
        .fn()
        .mockResolvedValueOnce('col-baseline-v112')
        .mockResolvedValueOnce('col-smoke-v112')
        .mockResolvedValueOnce('col-contract-v112'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-v112'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const result = await runBootstrap(
      createInputs({
        workspaceId: 'ws-existing',
        collectionSyncMode: 'version',
        specSyncMode: 'version',
        releaseLabel: 'v1.1.2',
        githubRefName: 'v1.1.2'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(postman.updateSpec).not.toHaveBeenCalledWith(
      'spec-current',
      VALID_SPEC_31,
      'ws-existing'
    );
    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-existing',
      'core-payments v1.1.2',
      VALID_SPEC_31,
      '3.1'
    );
    expect(result['spec-id']).toBe('spec-v112');
  });

  it('reuses .postman/resources.yaml for version reruns before creating new assets', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn(),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn(),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    mkdirSync('.postman', { recursive: true });
    writeFileSync(
      '.postman/resources.yaml',
      stringifyYaml({
        workspace: { id: 'ws-from-file' },
        cloudResources: {
          specs: { 'spec-url:https://example.test/openapi.yaml': 'spec-from-file' },
          collections: {
            '../postman/curated/[Smoke] curated.json': 'col-additional-smoke-legacy',
            '../postman/curated/[Contract] curated.json': 'col-additional-contract-legacy',
            '../postman/collections/core-payments v1': 'col-baseline-from-file',
            '../postman/collections/[Smoke] core-payments v1': 'col-smoke-from-file',
            '../postman/collections/[Contract] core-payments v1': 'col-contract-from-file'
          },
          additionalCollections: {
            '../postman/curated/[Smoke] curated.json': 'col-additional-smoke',
            '../postman/curated/[Contract] curated.json': 'col-additional-contract'
          }
        }
      })
    );

    const result = await runBootstrap(
      createInputs({ collectionSyncMode: 'version', releaseLabel: 'v1' }),
      {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(VALID_SPEC_31, { status: 200 })
      )
      }
    );

    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(postman.uploadSpec).not.toHaveBeenCalled();
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(postman.updateSpec).toHaveBeenCalledWith('spec-from-file', VALID_SPEC_31, 'ws-from-file');
    expect(result).toMatchObject({
      'workspace-id': 'ws-from-file',
      'spec-id': 'spec-from-file',
      'baseline-collection-id': 'col-baseline-generated',
      'smoke-collection-id': 'col-smoke-generated',
      'contract-collection-id': 'col-contract-generated'
    });
  });

  it('ignores repository-variable asset state when .postman/resources.yaml is absent', async () => {
    const previousRepository = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = 'postman-cs/bootstrap-action-test';

    try {
      const { core } = createCoreStub();
      const execStub = createExecStub();
      const ioStub = createIoStub();
      const postman = {
        addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
        findWorkspacesByName: vi.fn().mockResolvedValue([{ id: 'ws-from-vars', name: '[AF] core-payments' }]),
        generateCollection: vi
          .fn()
          .mockImplementation(async (_specId: string, _projectName: string, prefix: string) => {
            if (prefix === '') return 'col-baseline';
            if (prefix === '[Smoke]') return 'col-smoke';
            return 'col-contract';
          }),
        getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
        getTeams: vi.fn().mockResolvedValue([]),
        getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue('https://github.com/postman-cs/different-repo'),
        getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
        injectContractTests: vi.fn().mockResolvedValue([]),
        injectTests: vi.fn().mockResolvedValue(undefined),
        inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
        tagCollection: vi.fn().mockResolvedValue(undefined),
        uploadSpec: vi.fn().mockResolvedValue('spec-123'),
        updateSpec: vi.fn().mockResolvedValue(undefined),
        getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
      };
      const result = await runBootstrap(createInputs(), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      });

      expect(postman.createWorkspace).toHaveBeenCalled();
      expect(result['workspace-id']).toBe('ws-new');
    } finally {
      if (previousRepository === undefined) {
        delete process.env.GITHUB_REPOSITORY;
      } else {
        process.env.GITHUB_REPOSITORY = previousRepository;
      }
    }
  });

  it('skips governance assignment when postman-access-token is absent', async () => {
    const { core, warnings } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-id'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    const result = await runBootstrap(
      createInputs({ postmanAccessToken: undefined }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(result['workspace-id']).toBe('ws-123');
    expect(postman.createWorkspace).toHaveBeenCalled();
    expect(
      warnings.some((warning) =>
        warning.includes('Skipping cloud spec-to-collection linking')
        && warning.includes('postman-access-token is not configured')
      )
    ).toBe(true);
  });

  it('warns and continues when governance assignment fails', async () => {
    const { core, warnings } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-id'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const internalIntegration = createRollbackIntegration({
      assignWorkspaceToGovernanceGroup: vi.fn().mockRejectedValue(new Error('gateway 404'))
    });

    const result = await runBootstrap(
      createInputs({ domain: 'core\u2028banking' }),
      {
        core,
        exec: execStub,
        io: ioStub,
        internalIntegration,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(result['workspace-id']).toBe('ws-123');
    expect(internalIntegration.assignWorkspaceToGovernanceGroup).toHaveBeenCalledWith(
      'ws-123',
      'core\u2028banking',
      '{"core-banking":"Core Banking"}',
      undefined
    );
    const governanceWarning = warnings.find((warning) =>
      warning.includes('Failed to assign governance group')
    );
    expect(governanceWarning).toBeDefined();
    expect(governanceWarning).toContain('workspace ws-123');
    expect(governanceWarning).toContain('domain core banking');
    expect(governanceWarning).toContain('gateway 404');
    expect(governanceWarning).toContain('Remediation:');
    expect(governanceWarning).toMatch(/assign the governance group manually/i);
    expect(governanceWarning).toContain('[REDACTED]');
    expect(governanceWarning).not.toContain('postman-access-token');
    expect(governanceWarning).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalled();
  });

  it('warns with workspace and requester email context when invite fails, then continues', async () => {
    const { core, warnings } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-id'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi
        .fn()
        .mockRejectedValue(new Error('invite denied for pmak-test leaked')),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    const result = await runBootstrap(
      createInputs({ requesterEmail: 'owner@exam\nple.com' }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(result['workspace-id']).toBe('ws-123');
    const inviteWarning = warnings.find((warning) => warning.includes('Failed to invite requester'));
    expect(inviteWarning).toBeDefined();
    expect(inviteWarning).toContain('owner@exam ple.com');
    expect(inviteWarning).toContain('workspace ws-123');
    expect(inviteWarning).toContain('Remediation:');
    expect(inviteWarning).toContain('[REDACTED]');
    expect(inviteWarning).not.toContain('pmak-test');
    expect(inviteWarning).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(postman.tagCollection).toHaveBeenCalled();
  });

  it('warns with workspace and admin ids when admin assignment fails, then continues', async () => {
    const { core, warnings } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi
        .fn()
        .mockRejectedValue(new Error('admin role denied\nfor tok-secret-admin-xyz')),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-id'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    const result = await runBootstrap(
      createInputs({
        postmanAccessToken: 'tok-secret-admin-xyz',
        workspaceAdminUserIds: '101,\r102'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(result['workspace-id']).toBe('ws-123');
    const adminWarning = warnings.find((warning) => warning.includes('Failed to add team admins'));
    expect(adminWarning).toBeDefined();
    expect(adminWarning).toContain('101, 102');
    expect(adminWarning).toContain('workspace ws-123');
    expect(adminWarning).toContain('Remediation:');
    expect(adminWarning).toContain('[REDACTED]');
    expect(adminWarning).not.toContain('tok-secret-admin-xyz');
    expect(adminWarning).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(postman.tagCollection).toHaveBeenCalled();
  });

  it('passes syncExamples=false when configured', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const internalIntegration = createRollbackIntegration({
      assignWorkspaceToGovernanceGroup: vi.fn().mockResolvedValue(undefined)
    });

    await runBootstrap(
      createInputs({ syncExamples: false }),
      {
        core,
        exec: execStub,
        io: ioStub,
        internalIntegration,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalledWith(
      'spec-123',
      [
        expect.objectContaining({
          collectionId: 'col-baseline-generated',
          options: expect.any(Object),
          syncOptions: { syncExamples: false }
        }),
        expect.objectContaining({
          collectionId: 'col-smoke-generated',
          syncOptions: { syncExamples: false }
        }),
        expect.objectContaining({
          collectionId: 'col-contract-generated',
          syncOptions: { syncExamples: false }
        })
      ]
    );
    expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
  });

  it('runs without any GitHub dependency', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-id'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    const result = await runBootstrap(
      createInputs(),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(result['workspace-id']).toBe('ws-123');
    expect(result['spec-id']).toBe('spec-123');
  });

  it('version mode reuses legacy baseline resources.yaml collection paths', async () => {
    const { core, infos } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi
        .fn()
        .mockImplementation(async (_specId: string, _projectName: string, prefix: string) => {
          if (prefix === '') return 'col-baseline-v2';
          if (prefix === '[Smoke]') return 'col-smoke-v2';
          return 'col-contract-v2';
        }),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-v2'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const resources = {
      workspace: { id: 'ws-current' },
      cloudResources: {
        collections: {
          '../postman/collections/[Baseline] core-payments v2.0.0': 'col-baseline-current',
          '../postman/collections/[Smoke] core-payments v2.0.0': 'col-smoke-current',
          '../postman/collections/[Contract] core-payments v2.0.0': 'col-contract-current'
        }
      }
    };
    mkdirSync('.postman', { recursive: true });
    writeFileSync('.postman/resources.yaml', stringifyYaml(resources));

    const result = await runBootstrap(
      createInputs({
        collectionSyncMode: 'version',
        specSyncMode: 'version',
        releaseLabel: 'v2.0.0'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(postman.generateCollection).not.toHaveBeenCalled();
    // Version mode with changed content always imports fresh local payloads.
    expect(result['baseline-collection-id']).toBe('col-baseline-generated');
    expect(result['smoke-collection-id']).toBe('col-smoke-generated');
    expect(result['contract-collection-id']).toBe('col-contract-generated');
    expect(infos).toContain('Resolved baseline-collection-id from .postman/resources.yaml');
    expect(infos).toContain('Resolved smoke-collection-id from .postman/resources.yaml');
    expect(infos).toContain('Resolved contract-collection-id from .postman/resources.yaml');
  });

  it('versioned runs do not emit releases-json or write releases.yaml', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi
        .fn()
        .mockImplementation(async (_specId: string, _projectName: string, prefix: string) => {
          if (prefix === '') return 'col-baseline-v2';
          if (prefix === '[Smoke]') return 'col-smoke-v2';
          return 'col-contract-v2';
        }),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-v2'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    const result = await runBootstrap(
      createInputs({
        collectionSyncMode: 'version',
        specSyncMode: 'version',
        releaseLabel: 'v2.0.0'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect('releases-json' in result).toBe(false);
    expect(existsSync('.postman/releases.yaml')).toBe(false);
  });

  it('never invokes the Postman CLI lint, including when a PMAK is present', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-id'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };

    const result = await runBootstrap(
      createInputs(),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(result['workspace-id']).toBe('ws-123');
    expect(JSON.parse(result['lint-summary-json'])).toEqual({
      status: 'skipped',
      reason: 'bootstrap does not invoke the Postman CLI lint'
    });
    expect(ioStub.which).not.toHaveBeenCalled();
    expect(execStub.getExecOutput).not.toHaveBeenCalled();
  });

  it('auto-detects openapi 3.1 from spec content when openapiVersion input is empty', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn()
        .mockResolvedValueOnce('col-baseline')
        .mockResolvedValueOnce('col-smoke')
        .mockResolvedValueOnce('col-contract'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-31'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(undefined)
    };

    await runBootstrap(
      createInputs({ openapiVersion: '' }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, {
            status: 200
          })
        )
      }
    );

    expect(postman.uploadSpec).toHaveBeenCalledWith(
      'ws-123',
      'core-payments',
      expect.any(String),
      '3.1'
    );
  });

  it('rejects explicit openapi-version when it conflicts with spec content', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn()
        .mockResolvedValueOnce('col-baseline')
        .mockResolvedValueOnce('col-smoke')
        .mockResolvedValueOnce('col-contract'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-30'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(undefined)
    };

    await expect(
      runBootstrap(
        createInputs({ openapiVersion: '3.0' }),
        {
          core,
          exec: execStub,
          io: ioStub,
          postman: withContractHelpers(postman),
          specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
            new Response(VALID_SPEC_31, {
              status: 200
            })
          )
        }
      )
    ).rejects.toThrow('openapi-version input 3.0 does not match spec content OpenAPI 3.1');

    expect(postman.uploadSpec).not.toHaveBeenCalled();
  });

  it('normalizeSpecDocument adds summary from operationId or METHOD+path', () => {
    const warn = vi.fn();
    const withId = normalizeSpecDocument(
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'T', version: '1' },
        paths: { '/pets': { get: { operationId: 'listPets' } } }
      }),
      warn
    );
    expect(JSON.parse(withId).paths['/pets'].get.summary).toBe('listPets');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('operationId'));

    const warn2 = vi.fn();
    const bare = normalizeSpecDocument(
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'T', version: '1' },
        paths: { '/x': { post: {} } }
      }),
      warn2
    );
    expect(JSON.parse(bare).paths['/x'].post.summary).toBe('POST /x');
    expect(warn2).toHaveBeenCalledWith(expect.stringContaining('method + path'));
  });

  it('normalizeSpecDocument truncates long summaries', () => {
    const long = 'x'.repeat(250);
    const warn = vi.fn();
    const out = normalizeSpecDocument(
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'T', version: '1' },
        paths: { '/a': { get: { summary: long } } }
      }),
      warn
    );
    const s = JSON.parse(out).paths['/a'].get.summary as string;
    expect(s.length).toBe(200);
    expect(s.endsWith('…')).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('truncated'));
  });

  it('normalizeSpecDocument normalises summaries in OAS 3.1 webhooks', () => {
    const warn = vi.fn();
    const out = normalizeSpecDocument(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'T', version: '1' },
        paths: { '/pets': { get: { summary: 'List pets' } } },
        webhooks: {
          petAdopted: { post: { operationId: 'petAdoptedWebhook' } }
        }
      }),
      warn
    );
    const doc = JSON.parse(out);
    expect(doc.webhooks.petAdopted.post.summary).toBe('petAdoptedWebhook');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('operationId'));
  });

  it('normalizeSpecDocument falls back to METHOD+key for webhooks with no summary or operationId', () => {
    const warn = vi.fn();
    const out = normalizeSpecDocument(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'T', version: '1' },
        paths: {},
        webhooks: { userCreated: { post: {} } }
      }),
      warn
    );
    const doc = JSON.parse(out);
    expect(doc.webhooks.userCreated.post.summary).toBe('POST userCreated');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('method + path'));
  });

  it('normalizeSpecDocument normalises summaries in OAS 3.1 webhooks (YAML input)', () => {
    const warn = vi.fn();
    const yamlInput = stringifyYaml({
      openapi: '3.1.0',
      info: { title: 'T', version: '1' },
      paths: {},
      webhooks: { orderPlaced: { post: { operationId: 'onOrderPlaced' } } }
    });
    const out = normalizeSpecDocument(yamlInput, warn);
    const doc = parseYaml(out) as Record<string, unknown>;
    const webhooks = doc.webhooks as Record<string, Record<string, Record<string, unknown>>>;
    expect(webhooks.orderPlaced.post.summary).toBe('onOrderPlaced');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('operationId'));
  });

  it('normalizeSpecDocument ignores webhooks field when absent (OAS 3.0 spec)', () => {
    const warn = vi.fn();
    const out = normalizeSpecDocument(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'T', version: '1' },
        paths: { '/a': { get: { summary: 'Get A' } } }
      }),
      warn
    );
    const doc = JSON.parse(out);
    expect(doc.webhooks).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('forwards supported local OpenAPI options without converter-only includeWebhooks', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn(),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const internalIntegration = createRollbackIntegration();
    const wrapped = withContractHelpers(postman);

    await runBootstrap(
      createInputs({ folderStrategy: 'Tags', nestedFolderHierarchy: true, requestNameSource: 'URL' }),
      {
        core,
        exec: execStub,
        io: ioStub,
        internalIntegration,
        postman: wrapped,
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      }
    );

    expect(
      (wrapped as unknown as { importV2Collection: ReturnType<typeof vi.fn> }).importV2Collection
    ).toHaveBeenCalledTimes(3);
    expect(postman.generateCollection).not.toHaveBeenCalled();
    expect(internalIntegration.linkCollectionsToSpecification).toHaveBeenCalledWith(
      'spec-123',
      expect.arrayContaining([
        expect.objectContaining({
          options: expect.objectContaining({
            folderStrategy: 'Tags',
            nestedFolderHierarchy: true,
            requestNameSource: 'URL'
          })
        })
      ])
    );
    const linked = internalIntegration.linkCollectionsToSpecification.mock.calls[0]?.[1] ?? [];
    expect(linked).toHaveLength(3);
    for (const entry of linked) {
      expect(entry.options).not.toHaveProperty('includeWebhooks');
    }
  });
});

describe('OpenAPI 3.0 lint compatibility', () => {
  it('downgrades only the accepted OpenAPI 3.0 type null lint finding', () => {
    const summary = applyOas30TypeNullLintCompatibility(
      {
        errors: 2,
        violations: [
          {
            severity: 'ERROR',
            issue: '"type" property must be equal to one of the allowed values',
            path: '$.components.schemas.Criteria.properties.value.oneOf[1].type'
          },
          { severity: 'ERROR', issue: 'required property is missing', path: '$.info.title' }
        ],
        warnings: 0
      },
      ['components.schemas.Criteria.properties.value.oneOf.1.type']
    );

    expect(summary.errors).toBe(1);
    expect(summary.warnings).toBe(1);
    expect(summary.violations[0]?.severity).toBe('WARNING');
    expect(summary.violations[1]?.severity).toBe('ERROR');
  });
});

  describe('repository link preflight', () => {
    function createPreflightPostman(overrides: Record<string, unknown> = {}) {
      return {
        addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
        createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-new' }),
        findWorkspacesByName: vi.fn().mockResolvedValue([]),
        generateCollection: vi
          .fn()
          .mockImplementation(async (_specId: string, _projectName: string, prefix: string) => {
            if (prefix === '') return 'col-baseline';
            if (prefix === '[Smoke]') return 'col-smoke';
            return 'col-contract';
          }),
        getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
        getTeams: vi.fn().mockResolvedValue([]),
        getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
        getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
        injectContractTests: vi.fn().mockResolvedValue([]),
        injectTests: vi.fn().mockResolvedValue(undefined),
        inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
        tagCollection: vi.fn().mockResolvedValue(undefined),
        uploadSpec: vi.fn().mockResolvedValue('spec-123'),
        updateSpec: vi.fn().mockResolvedValue(undefined),
        getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31),
        ...overrides
      };
    }

    it('adopts the linked-visible workspace and skips name-based selection/creation', async () => {
      const { core, infos } = createCoreStub();
      const postman = createPreflightPostman();
      const findWorkspaceForRepo = vi.fn().mockResolvedValue({
        state: 'linked-visible',
        workspace: { id: 'ws-linked', name: 'Linked Payments' }
      });
      const internalIntegration = createRollbackIntegration({ findWorkspaceForRepo });

      const result = await runBootstrap(createInputs(), {
        core,
        exec: createExecStub(),
        io: createIoStub(),
        internalIntegration,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      });

      expect(findWorkspaceForRepo).toHaveBeenCalledWith(
        'https://github.com/postman-cs/bootstrap-action-test'
      );
      expect(postman.createWorkspace).not.toHaveBeenCalled();
      expect(postman.findWorkspacesByName).not.toHaveBeenCalled();
      expect(result['workspace-id']).toBe('ws-linked');
      expect(
        infos.some((line) =>
          line.includes('adopting it as the canonical workspace')
          && line.includes('ws-linked')
        )
      ).toBe(true);
    });

    it('fails fast on linked-invisible before any workspace or asset creation', async () => {
      const { core } = createCoreStub();
      const postman = createPreflightPostman();
      const findWorkspaceForRepo = vi.fn().mockResolvedValue({
        state: 'linked-invisible',
        workspaceId: 'ws-hidden'
      });
      const internalIntegration = createRollbackIntegration({ findWorkspaceForRepo });
      const expectedMessage =
        'REPOSITORY_LINK_CONFLICT_INVISIBLE: Repository https://github.com/postman-cs/bootstrap-action-test at path / is linked to workspace ws-hidden, but these credentials cannot view it. No Postman assets were changed. Ask its owner or a team admin to disconnect it.';

      let thrown: unknown;
      try {
        await runBootstrap(createInputs(), {
          core,
          exec: createExecStub(),
          io: createIoStub(),
          internalIntegration,
          postman: withContractHelpers(postman),
          specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
            new Response(VALID_SPEC_31, { status: 200 })
          )
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(expectedMessage);

      expect(postman.createWorkspace).not.toHaveBeenCalled();
      expect(postman.findWorkspacesByName).not.toHaveBeenCalled();
      expect(postman.addAdminsToWorkspace).not.toHaveBeenCalled();
      expect(postman.inviteRequesterToWorkspace).not.toHaveBeenCalled();
      expect(postman.uploadSpec).not.toHaveBeenCalled();
      expect(postman.updateSpec).not.toHaveBeenCalled();
      expect(postman.generateCollection).not.toHaveBeenCalled();
      expect(postman.injectTests).not.toHaveBeenCalled();
      expect(postman.injectContractTests).not.toHaveBeenCalled();
      expect(postman.tagCollection).not.toHaveBeenCalled();
      expect(internalIntegration.assignWorkspaceToGovernanceGroup).not.toHaveBeenCalled();
      expect(internalIntegration.linkCollectionsToSpecification).not.toHaveBeenCalled();
      expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
    });

    it('appends org-mode remediation when workspace-team-id is set on linked-invisible', async () => {
      const { core } = createCoreStub();
      const postman = createPreflightPostman();
      const internalIntegration = createRollbackIntegration({
        findWorkspaceForRepo: vi.fn().mockResolvedValue({
          state: 'linked-invisible',
          workspaceId: 'ws-hidden'
        })
      });
      const expectedMessage =
        'REPOSITORY_LINK_CONFLICT_INVISIBLE: Repository https://github.com/postman-cs/bootstrap-action-test at path / is linked to workspace ws-hidden, but these credentials cannot view it. No Postman assets were changed. Ask its owner or a team admin to disconnect it. Verify workspace-team-id; if the owner is in another sub-team, ask that sub-team\'s admin to disconnect it.';

      let thrown: unknown;
      try {
        await runBootstrap(createInputs({ workspaceTeamId: '132319' }), {
          core,
          exec: createExecStub(),
          io: createIoStub(),
          internalIntegration,
          postman: withContractHelpers(postman),
          specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
            new Response(VALID_SPEC_31, { status: 200 })
          )
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(expectedMessage);

      expect(postman.createWorkspace).not.toHaveBeenCalled();
      expect(postman.findWorkspacesByName).not.toHaveBeenCalled();
      expect(postman.addAdminsToWorkspace).not.toHaveBeenCalled();
      expect(postman.inviteRequesterToWorkspace).not.toHaveBeenCalled();
      expect(postman.uploadSpec).not.toHaveBeenCalled();
      expect(postman.updateSpec).not.toHaveBeenCalled();
      expect(postman.generateCollection).not.toHaveBeenCalled();
      expect(postman.injectTests).not.toHaveBeenCalled();
      expect(postman.injectContractTests).not.toHaveBeenCalled();
      expect(postman.tagCollection).not.toHaveBeenCalled();
      expect(internalIntegration.assignWorkspaceToGovernanceGroup).not.toHaveBeenCalled();
      expect(internalIntegration.linkCollectionsToSpecification).not.toHaveBeenCalled();
      expect(internalIntegration.syncCollection).not.toHaveBeenCalled();
    });

    it('proceeds with existing behavior when the probe reports free', async () => {
      const { core } = createCoreStub();
      const postman = createPreflightPostman();
      const findWorkspaceForRepo = vi.fn().mockResolvedValue({ state: 'free' });
      const internalIntegration = createRollbackIntegration({ findWorkspaceForRepo });

      const result = await runBootstrap(createInputs(), {
        core,
        exec: createExecStub(),
        io: createIoStub(),
        internalIntegration,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      });

      expect(findWorkspaceForRepo).toHaveBeenCalled();
      expect(postman.createWorkspace).toHaveBeenCalled();
      expect(result['workspace-id']).toBe('ws-new');
    });

    it('warns and proceeds when the probe returns unknown', async () => {
      const { core, warnings } = createCoreStub();
      const postman = createPreflightPostman();
      const findWorkspaceForRepo = vi.fn().mockResolvedValue({
        state: 'unknown',
        reason: 'HTTP 502 from Bifrost proxy'
      });
      const internalIntegration = createRollbackIntegration({ findWorkspaceForRepo });

      const result = await runBootstrap(createInputs(), {
        core,
        exec: createExecStub(),
        io: createIoStub(),
        internalIntegration,
        postman: withContractHelpers(postman),
        specFetcher: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(VALID_SPEC_31, { status: 200 })
        )
      });

      expect(postman.createWorkspace).toHaveBeenCalled();
      expect(result['workspace-id']).toBe('ws-new');
      expect(
        warnings.some((warning) =>
          warning.includes('Repository link preflight')
          && warning.includes('HTTP 502')
        )
      ).toBe(true);
    });
  });

  it('fails with team list when org-mode detected and no workspace-team-id', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('13347347'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 132109, name: 'Field Services', handle: 'fs', organizationId: 13347347 },
        { id: 132118, name: 'Customer Ed', handle: 'ce', organizationId: 13347347 }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await expect(
      runBootstrap(createInputs(), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher
      })
    ).rejects.toThrow('Org-mode account detected');

    expect(postman.createWorkspace).not.toHaveBeenCalled();
  });

  it('passes workspace-team-id to createWorkspace for org-mode accounts', async () => {
    const { core, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const callOrder: string[] = [];
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      configureTeamContext: vi.fn(() => {
        callOrder.push('configureTeamContext');
      }),
      createWorkspace: vi.fn(async () => {
        callOrder.push('createWorkspace');
        return { id: 'ws-org' };
      }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('13347347'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const internalIntegration = createRollbackIntegration({
      assignWorkspaceToGovernanceGroup: vi.fn().mockResolvedValue(undefined),
      configureTeamContext: vi.fn(() => {
        callOrder.push('internalIntegration.configureTeamContext');
      })
    });
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await runBootstrap(createInputs({ workspaceTeamId: '132319' }), {
      core,
      exec: execStub,
      io: ioStub,
      internalIntegration,
      postman: withContractHelpers(postman),
      specFetcher
    });

    expect(postman.configureTeamContext).toHaveBeenCalledWith('132319', true);
    expect(internalIntegration.configureTeamContext).toHaveBeenCalledWith('132319', true);
    expect(callOrder.indexOf('configureTeamContext')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('createWorkspace')).toBeGreaterThan(callOrder.indexOf('configureTeamContext'));
    expect(callOrder.indexOf('createWorkspace')).toBeGreaterThan(
      callOrder.indexOf('internalIntegration.configureTeamContext')
    );
    expect(postman.createWorkspace).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      132319
    );
    expect(outputs['workspace-id']).toBe('ws-org');
  });

  it('skips org-mode detection when workspace-id is already provided', async () => {
    const { core, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('13347347'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 132109, name: 'FS', handle: 'fs', organizationId: 13347347 },
        { id: 132118, name: 'CE', handle: 'ce', organizationId: 13347347 }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await runBootstrap(createInputs({ workspaceId: 'ws-existing' }), {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher
    });

    expect(postman.createWorkspace).not.toHaveBeenCalled();
    expect(outputs['workspace-id']).toBe('ws-existing');
  });

  it('fails before creating a workspace when squad discovery is unavailable', async () => {
    const { core } = createCoreStub();
    const warnings: string[] = [];
    core.warning = vi.fn((msg: string) => warnings.push(msg));
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi
        .fn()
        .mockRejectedValue(
          new SquadDiscoveryUnavailableError(
            new HttpError({
              method: 'GET',
              url: 'https://bifrost.example/ws/proxy',
              status: 403,
              statusText: 'Forbidden',
              responseBody: 'You are not authorized to perform this action'
            })
          )
        ),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    // Indeterminate discovery is no longer downgraded to a warning: creating
    // here is what produced the late visibility-flip 403 on org accounts.
    let thrown: unknown;
    try {
      await runBootstrap(createInputs({ projectName: 'core\u2028payments' }), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    expect(message).toContain('workspace-team-id');
    expect(message).toContain('POSTMAN_WORKSPACE_TEAM_ID');
    expect(message).toContain('--workspace-team-id');
    expect(message).toContain('403');
    // Still masked and single-line, as the warning it replaces was.
    expect(message).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(
      warnings.find((w) => w.includes('Could not check for org-mode'))
    ).toBeUndefined();
    expect(postman.createWorkspace).not.toHaveBeenCalled();
  });

  it('warns and proceeds when squad discovery fails with a generic error', async () => {
    const { core } = createCoreStub();
    const warnings: string[] = [];
    core.warning = vi.fn((msg: string) => warnings.push(msg));
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockRejectedValue(new Error('gateway timeout')),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    const result = await runBootstrap(createInputs({ projectName: 'core\u2028payments' }), {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher
    });

    const squadWarning = warnings.find((warning) =>
      warning.includes('Could not check for org-mode sub-teams')
    );
    expect(squadWarning).toBeDefined();
    expect(squadWarning).toContain('provisioning workspace [AF] core payments');
    expect(squadWarning).toContain('gateway timeout');
    expect(squadWarning).toContain('continuing without org-mode team context (orgMode=false)');
    expect(squadWarning).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(postman.createWorkspace).toHaveBeenCalled();
    expect(result).toMatchObject({
      'workspace-id': 'ws-123',
      'spec-id': 'spec-123'
    });
  });

  it('throws when workspace-team-id is non-numeric', async () => {
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-123' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await expect(
      runBootstrap(createInputs({ workspaceTeamId: 'not-a-number' }), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher
      })
    ).rejects.toThrow('workspace-team-id must be a numeric sub-team ID');
  });

  it('auto-picks sub-team when a service-account PMAK returns exactly one sub-team carrying organizationId', async () => {
    // Real-world service-account key case: GET /teams returns a single team,
    // the team's organizationId is non-null (parent account is org-mode). Since
    // there is no ambiguity, the action should auto-pick teams[0].id as
    // workspaceTeamId, log an info message, and proceed to createWorkspace
    // instead of throwing and requiring the caller to echo the ID back.
    const { core, infos } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-auto' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('83498'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 83498, name: 'jared-service-account-test', handle: 'jaredserviceaccounttest', organizationId: 987442 }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await runBootstrap(createInputs(), {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher
    });

    expect(postman.createWorkspace).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      83498
    );
    expect(infos.some(msg => msg.includes('Org-mode account detected. Using sub-team 83498 (jared-service-account-test)'))).toBe(true);
  });

  it('throws with team list when org-mode detected with multiple sub-teams and no workspace-team-id', async () => {
    // Ambiguous case: PMAK has access to more than one sub-team. We cannot pick
    // for the caller, so the existing actionable error must still fire and list
    // all available sub-teams.
    const { core } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-unused' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('83498'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 83498, name: 'jared-service-account-test', handle: 'jaredserviceaccounttest', organizationId: 987442 },
        { id: 83499, name: 'jared-service-account-test-2', handle: 'jaredserviceaccounttest2', organizationId: 987442 }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await expect(
      runBootstrap(createInputs(), {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher
      })
    ).rejects.toThrow(/Org-mode account detected[\s\S]*83498[\s\S]*jared-service-account-test[\s\S]*83499[\s\S]*jared-service-account-test-2/);

    expect(postman.createWorkspace).not.toHaveBeenCalled();
  });

  it('honors explicit workspace-team-id override even when single org-mode sub-team is present', async () => {
    // Override path: when the caller passes workspaceTeamId explicitly the
    // auto-pick block must be skipped entirely and createWorkspace must receive
    // the caller-supplied ID, not teams[0].id.
    const { core, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-override' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('83498'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 83498, name: 'jared-service-account-test', handle: 'jaredserviceaccounttest', organizationId: 987442 }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await runBootstrap(createInputs({ workspaceTeamId: '999' }), {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher
    });

    expect(postman.createWorkspace).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      999
    );
    expect(outputs['workspace-id']).toBe('ws-override');
  });

  it('emits an EU workspace-url when postmanRegion is eu', async () => {
    const { core, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-eu-1' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 12345, name: 'eu-team', handle: 'euteam', organizationId: null }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await runBootstrap(
      createInputs({
        postmanRegion: 'eu',
        postmanWebBase: 'https://go.eu.postman.co'
      }),
      {
        core,
        exec: execStub,
        io: ioStub,
        postman: withContractHelpers(postman),
        specFetcher
      }
    );

    expect(outputs['workspace-url']).toBe('https://go.eu.postman.co/workspace/ws-eu-1');
  });

  it('does not flag org-mode when a single team has a null organizationId (non-org account)', async () => {
    // Negative case: single-team accounts that are NOT org-mode must keep
    // proceeding to workspace creation. A null organizationId on the one and
    // only team is the authoritative "not org-mode" signal.
    const { core, outputs } = createCoreStub();
    const execStub = createExecStub();
    const ioStub = createIoStub();
    const postman = {
      addAdminsToWorkspace: vi.fn().mockResolvedValue(undefined),
      createWorkspace: vi.fn().mockResolvedValue({ id: 'ws-created' }),
      findWorkspacesByName: vi.fn().mockResolvedValue([]),
      generateCollection: vi.fn().mockResolvedValue('col-1'),
      getAutoDerivedTeamId: vi.fn().mockResolvedValue('12345'),
      getTeams: vi.fn().mockResolvedValue([
        { id: 12345, name: 'solo-team', handle: 'soloteam', organizationId: null }
      ]),
      getWorkspaceGitRepoUrl: vi.fn().mockResolvedValue(null),
      getWorkspaceVisibility: vi.fn().mockResolvedValue('team'),
      injectContractTests: vi.fn().mockResolvedValue([]),
      injectTests: vi.fn().mockResolvedValue(undefined),
      inviteRequesterToWorkspace: vi.fn().mockResolvedValue(undefined),
      tagCollection: vi.fn().mockResolvedValue(undefined),
      uploadSpec: vi.fn().mockResolvedValue('spec-123'),
      updateSpec: vi.fn().mockResolvedValue(undefined),
      getSpecContent: vi.fn().mockResolvedValue(PREVIOUS_SPEC_31)
    };
    const specFetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(VALID_SPEC_31, { status: 200 })
    );

    await runBootstrap(createInputs(), {
      core,
      exec: execStub,
      io: ioStub,
      postman: withContractHelpers(postman),
      specFetcher
    });

    expect(postman.createWorkspace).toHaveBeenCalled();
    expect(outputs['workspace-id']).toBe('ws-created');
  });
