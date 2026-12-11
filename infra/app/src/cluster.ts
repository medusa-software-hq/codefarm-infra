import * as gcp from '@pulumi/gcp';
import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import frontend from '../artifacts/frontend.json' with { type: 'json' };
import sandbox from '../artifacts/sandbox.json' with { type: 'json' };
import service from '../artifacts/service.json' with { type: 'json' };
import worker from '../artifacts/worker.json' with { type: 'json' };
import { databaseUrl } from './database.ts';
import {
  apiHostname,
  clusterHostname,
  namespace,
  platformProjectId,
  project,
  sandboxNamespace,
  serviceAccountName,
  workerAccountName,
} from './environment.ts';
import { githubToken } from './github.ts';
import { llmApiKey } from './llm.ts';

// Codefarm in the organization's shared cluster, in the namespace the foundation gave this
// environment, served through the shared Gateway behind IAP, and to programs with API keys at a
// host of their own, which IAP isn't on for

const cluster = gcp.container.getClusterOutput({
  project: platformProjectId,
  location: 'europe-central2-a',
  name: 'platform',
});

/** The cluster's control plane, as reached through its DNS endpoint, which IAM guards. */
const controlPlaneEndpoint = cluster.controlPlaneEndpointsConfigs.apply(
  (configs) => `https://${configs[0]!.dnsEndpointConfigs[0]!.endpoint}`,
);

/** The identity applying or previewing this stack, whose short-lived token the cluster accepts. */
const accessToken = gcp.organizations.getClientConfigOutput().accessToken;

const provider = new k8s.Provider('platform', {
  kubeconfig: pulumi.secret(
    pulumi.all([controlPlaneEndpoint, accessToken]).apply(([server, token]) =>
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        clusters: [{ name: 'platform', cluster: { server } }],
        users: [{ name: 'applier', user: { token } }],
        contexts: [{ name: 'platform', context: { cluster: 'platform', user: 'applier' } }],
        'current-context': 'platform',
      }),
    ),
  ),
  namespace,
});

const opts = { provider };

/** Where a deployable's secrets are mounted. */
const secretsPath = '/var/run/secrets/codefarm';

/**
 * How long an apply waits for a Deployment's pods to become ready, rather than Pulumi's default 10
 * minutes: a healthy rollout takes well under one, so a pod that can't start fails the apply soon.
 */
const rolloutTimeout = { 'pulumi.com/timeoutSeconds': '180' };

/** What a deployable has besides its image, its secrets and its environment. */
interface DeployableOptions {
  /** Whether it talks to the cluster's API, as its service account, whose token is mounted. */
  readonly clusterAccess?: boolean;
  /** Ports it's reached at besides `http`, by its Service too. */
  readonly ports?: readonly { readonly name: string; readonly port: number }[];
  /** How much memory it may take, beyond what it asks for. */
  readonly memoryLimit?: string;
}

/**
 * One of the images `codefarm` built, as pinned by digest: the service, which answers the API, or
 * the worker, which runs the agent. Each runs as a Kubernetes service account of its own, which IAM
 * lets read its secrets through Workload Identity, and is reached through a Service of its own name.
 */
function deployable(
  role: 'service' | 'worker',
  image: string,
  accountName: string,
  secrets: Record<string, pulumi.Input<string>>,
  env: k8s.types.input.core.v1.EnvVar[],
  options: DeployableOptions = {},
) {
  const ports = options.ports ?? [];

  const account = new k8s.core.v1.ServiceAccount(
    role,
    {
      metadata: { name: accountName },
      automountServiceAccountToken: options.clusterAccess ?? false,
    },
    opts,
  );

  // What the Secret Manager add-on mounts into the pods, as their identity may read
  const secretProviderClass = new k8s.apiextensions.CustomResource(
    `${role}-secrets`,
    {
      apiVersion: 'secrets-store.csi.x-k8s.io/v1',
      kind: 'SecretProviderClass',
      metadata: { name: `${role}-secrets` },
      spec: {
        provider: 'gke',
        parameters: {
          secrets: pulumi
            .all(Object.entries(secrets).map(([path, id]) => pulumi.all([path, id])))
            .apply((entries) =>
              entries
                .map(([path, id]) => `- resourceName: "${id}/versions/latest"\n  path: "${path}"\n`)
                .join(''),
            ),
        },
      },
    },
    opts,
  );

  const labels = { app: role };

  new k8s.apps.v1.Deployment(
    role,
    {
      metadata: { name: role, annotations: rolloutTimeout },
      spec: {
        replicas: 1,
        selector: { matchLabels: labels },
        // The old pod goes before the new one starts, as the namespace's quota has no room for
        // both; the worker gives its jobs back as it stops, and the new one carries on with them
        strategy: { rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName: account.metadata.name,
            // Pods on nodes that serve Workload Identity, which the Secret Manager add-on needs
            nodeSelector: { 'iam.gke.io/gke-metadata-server-enabled': 'true' },
            volumes: [
              {
                name: 'secrets',
                csi: {
                  driver: 'secrets-store-gke.csi.k8s.io',
                  readOnly: true,
                  volumeAttributes: { secretProviderClass: secretProviderClass.metadata.name },
                },
              },
            ],
            containers: [
              {
                name: role,
                image,
                ports: [
                  { name: 'http', containerPort: 8080 },
                  ...ports.map(({ name, port }) => ({ name, containerPort: port })),
                ],
                env: [
                  // Which its logs name their traces by
                  { name: 'GOOGLE_CLOUD_PROJECT', value: project },
                  { name: 'CODEFARM_DATABASE_URL_FILE', value: `${secretsPath}/database-url` },
                  ...env,
                ],
                volumeMounts: [{ name: 'secrets', mountPath: secretsPath, readOnly: true }],
                resources: {
                  // Mostly idle, waiting on the model or the browser
                  requests: { cpu: '25m', memory: '384Mi' },
                  limits: { memory: options.memoryLimit ?? '512Mi' },
                },
                readinessProbe: { httpGet: { path: '/healthz', port: 'http' } },
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 65532,
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ['ALL'] },
                },
              },
            ],
          },
        },
      },
    },
    opts,
  );

  return new k8s.core.v1.Service(
    role,
    {
      metadata: { name: role },
      spec: {
        selector: labels,
        ports: [
          { name: 'http', port: 80, targetPort: 'http' },
          ...ports.map(({ name, port }) => ({ name, port, targetPort: name })),
        ],
      },
    },
    opts,
  );
}

/** Where tasks' sandboxes' daemons dial the worker. */
const sandboxPort = 8081;

const workerService = deployable(
  'worker',
  worker.image,
  workerAccountName,
  {
    'database-url': databaseUrl.id,
    'llm-api-key': llmApiKey.id,
    'github-token': githubToken.id,
  },
  [
    // Read on every use, so a new version reaches it without a restart
    { name: 'CODEFARM_LLM_API_KEY_FILE', value: `${secretsPath}/llm-api-key` },
    { name: 'CODEFARM_GITHUB_TOKEN_FILE', value: `${secretsPath}/github-token` },
    // Tasks' sandboxes: pods of the image `codefarm` built, in the namespace the foundation made
    // for them, whose daemons dial the worker's Service
    { name: 'CODEFARM_SANDBOX_NAMESPACE', value: sandboxNamespace },
    { name: 'CODEFARM_SANDBOX_IMAGE', value: sandbox.image },
    {
      name: 'CODEFARM_SANDBOX_WORKER_URL',
      value: `http://worker.${namespace}.svc.cluster.local:${sandboxPort}`,
    },
  ],
  {
    // Starts and deletes sandboxes' pods, as the foundation lets it
    clusterAccess: true,
    ports: [{ name: 'sandbox', port: sandboxPort }],
    // Moves repositories in and out of sandboxes with Git
    memoryLimit: '768Mi',
  },
);

// The sandboxes reach the worker, at the port their daemons dial, and nothing else here
new k8s.networking.v1.NetworkPolicy(
  'sandboxes-to-worker',
  {
    metadata: { name: 'sandboxes-to-worker' },
    spec: {
      podSelector: { matchLabels: { app: 'worker' } },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: { 'kubernetes.io/metadata.name': sandboxNamespace },
              },
            },
          ],
          ports: [{ protocol: 'TCP', port: sandboxPort }],
        },
      ],
    },
  },
  opts,
);

/** Where the service answers programs, telling them by their API keys alone. */
const apiPort = 8082;

const serviceService = deployable(
  'service',
  service.image,
  serviceAccountName,
  { 'database-url': databaseUrl.id },
  // Where it tells the worker there's a job, within the namespace
  [
    {
      name: 'CODEFARM_WORKER_URL',
      value: pulumi.interpolate`http://${workerService.metadata.name}`,
    },
  ],
  { ports: [{ name: 'api', port: apiPort }] },
);

/**
 * The service's port for programs, as a Service of its own, so the load balancer gives it a
 * backend of its own, which IAP isn't on for: the service reads no header IAP sets there.
 */
const serviceApiService = new k8s.core.v1.Service(
  'service-api',
  {
    metadata: { name: 'service-api' },
    spec: {
      selector: { app: 'service' },
      ports: [{ name: 'http', port: 80, targetPort: 'api' }],
    },
  },
  opts,
);

// The load balancer's own check of the API's backend, which the port for programs answers too
new k8s.apiextensions.CustomResource(
  'service-api-health-check',
  {
    apiVersion: 'networking.gke.io/v1',
    kind: 'HealthCheckPolicy',
    metadata: { name: 'service-api-health-check' },
    spec: {
      default: { config: { type: 'HTTP', httpHealthCheck: { requestPath: '/healthz' } } },
      targetRef: { group: '', kind: 'Service', name: serviceApiService.metadata.name },
    },
  },
  opts,
);

const frontendLabels = { app: 'frontend' };

/** The frontend's files, served by nginx from the image `codefarm` built. */
new k8s.apps.v1.Deployment(
  'frontend',
  {
    metadata: { name: 'frontend', annotations: rolloutTimeout },
    spec: {
      replicas: 1,
      selector: { matchLabels: frontendLabels },
      strategy: { rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: { labels: frontendLabels },
        spec: {
          automountServiceAccountToken: false,
          containers: [
            {
              name: 'frontend',
              image: frontend.image,
              ports: [{ name: 'http', containerPort: 8080 }],
              resources: {
                requests: { cpu: '10m', memory: '16Mi' },
                limits: { memory: '64Mi' },
              },
              readinessProbe: { httpGet: { path: '/', port: 'http' } },
              securityContext: {
                runAsNonRoot: true,
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['ALL'] },
              },
            },
          ],
        },
      },
    },
  },
  opts,
);

const frontendService = new k8s.core.v1.Service(
  'frontend',
  {
    metadata: { name: 'frontend' },
    spec: { selector: frontendLabels, ports: [{ name: 'http', port: 80, targetPort: 'http' }] },
  },
  opts,
);

for (const [name, target, healthPath] of [
  ['service', serviceService, '/healthz'],
  ['frontend', frontendService, '/'],
] as const) {
  const targetRef = { group: '', kind: 'Service', name: target.metadata.name };

  // Signs people in before the load balancer passes anything on; with no client of its own,
  // IAP uses a Google-managed one, which lets in only the organization's members
  new k8s.apiextensions.CustomResource(
    `${name}-iap`,
    {
      apiVersion: 'networking.gke.io/v1',
      kind: 'GCPBackendPolicy',
      metadata: { name: `${name}-iap` },
      spec: { default: { iap: { enabled: true } }, targetRef },
    },
    opts,
  );

  // The load balancer's own check, which needs an answer of 200
  new k8s.apiextensions.CustomResource(
    `${name}-health-check`,
    {
      apiVersion: 'networking.gke.io/v1',
      kind: 'HealthCheckPolicy',
      metadata: { name: `${name}-health-check` },
      spec: {
        default: { config: { type: 'HTTP', httpHealthCheck: { requestPath: healthPath } } },
        targetRef,
      },
    },
    opts,
  );
}

/**
 * Routes the environment's hostname through the shared Gateway: the API to the service, under the
 * path it answers at, and everything else to the frontend.
 */
new k8s.apiextensions.CustomResource(
  'app',
  {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'HTTPRoute',
    metadata: { name: 'app' },
    spec: {
      parentRefs: [{ name: 'shared', namespace: 'gateway', sectionName: 'https' }],
      hostnames: [clusterHostname],
      rules: [
        {
          matches: [{ path: { type: 'PathPrefix', value: '/api/' } }],
          filters: [
            {
              type: 'URLRewrite',
              urlRewrite: {
                path: { type: 'ReplacePrefixMatch', replacePrefixMatch: '/impl/api/' },
              },
            },
          ],
          backendRefs: [{ name: serviceService.metadata.name, port: 80 }],
        },
        { backendRefs: [{ name: frontendService.metadata.name, port: 80 }] },
      ],
    },
  },
  opts,
);

/**
 * Routes the API's host to the service's port for programs, the API at its root, with no IAP
 * before it: the service tells its callers by their API keys.
 */
new k8s.apiextensions.CustomResource(
  'api',
  {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'HTTPRoute',
    metadata: { name: 'api' },
    spec: {
      parentRefs: [{ name: 'shared', namespace: 'gateway', sectionName: 'https' }],
      hostnames: [apiHostname],
      rules: [
        {
          matches: [{ path: { type: 'PathPrefix', value: '/' } }],
          filters: [
            {
              type: 'URLRewrite',
              urlRewrite: {
                path: { type: 'ReplacePrefixMatch', replacePrefixMatch: '/impl/api/' },
              },
            },
          ],
          backendRefs: [{ name: serviceApiService.metadata.name, port: 80 }],
        },
      ],
    },
  },
  opts,
);

export const clusterUrl = `https://${clusterHostname}`;

/** Where programs call the API, with API keys. */
export const apiUrl = `https://${apiHostname}`;
