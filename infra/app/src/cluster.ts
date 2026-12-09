import * as gcp from '@pulumi/gcp';
import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import frontendImage from '../artifacts/frontend-image.json' with { type: 'json' };
import service from '../artifacts/service.json' with { type: 'json' };

// Codefarm in the organization's shared cluster, in the namespace the foundation gave this
// environment, served through the shared Gateway behind IAP

/** The organization's Platform project, which the foundation runs the shared cluster in. */
const platformProjectId = 'ms-platform-218efaf6';

const project = new pulumi.Config('gcp').require('project');

const config = new pulumi.Config();

/** Where the environment is served, under the domain its certificate covers. */
const clusterHostname = config.require('clusterHostname');

/** The environment's namespace, which the foundation creates and lets this stack deploy into. */
const namespace = config.require('namespace');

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

/** IAP's tokens name a backend service of this project in their audience, by its number. */
const platformProjectNumber = gcp.organizations.getProjectOutput({
  projectId: platformProjectId,
}).number;

/** What the service's pods run as, and what IAM grants roles to through Workload Identity. */
const serviceAccount = new k8s.core.v1.ServiceAccount(
  'service',
  { metadata: { name: 'service' }, automountServiceAccountToken: false },
  opts,
);

const serviceLabels = { app: 'service' };

/** The origin, running the image `codefarm` built, as pinned by digest. */
new k8s.apps.v1.Deployment(
  'service',
  {
    metadata: { name: 'service' },
    spec: {
      replicas: 1,
      selector: { matchLabels: serviceLabels },
      // The new pod is ready before the old one goes, within the namespace's quota
      strategy: { rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: { labels: serviceLabels },
        spec: {
          serviceAccountName: serviceAccount.metadata.name,
          containers: [
            {
              name: 'service',
              image: service.image,
              ports: [{ name: 'http', containerPort: 8080 }],
              env: [
                // Which its logs name their traces by
                { name: 'GOOGLE_CLOUD_PROJECT', value: project },
                // Only IAP's token says who's calling here; anyone signed in could set headers
                { name: 'CODEFARM_CALLER_SOURCE', value: 'iap' },
                { name: 'CODEFARM_IAP_PROJECT_NUMBER', value: platformProjectNumber },
              ],
              resources: {
                requests: { cpu: '100m', memory: '384Mi' },
                limits: { memory: '512Mi' },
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

const serviceService = new k8s.core.v1.Service(
  'service',
  {
    metadata: { name: 'service' },
    spec: { selector: serviceLabels, ports: [{ name: 'http', port: 80, targetPort: 'http' }] },
  },
  opts,
);

const frontendLabels = { app: 'frontend' };

/** The frontend's files, served by nginx from the image `codefarm` built. */
new k8s.apps.v1.Deployment(
  'frontend',
  {
    metadata: { name: 'frontend' },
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
              image: frontendImage.image,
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

export const clusterUrl = `https://${clusterHostname}`;
