import * as gcp from '@pulumi/gcp';
import * as pulumi from '@pulumi/pulumi';

/** The organization's Platform project, which the foundation runs the shared cluster in. */
export const platformProjectId = 'ms-platform-218efaf6';

/** The environment's project, which this stack manages. */
export const project = new pulumi.Config('gcp').require('project');

const config = new pulumi.Config();

/** Where the environment is served, under the domain its certificate covers. */
export const clusterHostname = config.require('clusterHostname');

/**
 * Where programs call the API with Codefarm's API keys, under the same domain: IAP isn't on for it,
 * as the service tells its callers by their keys.
 */
export const apiHostname = config.require('apiHostname');

/** The environment's namespace, which the foundation creates and lets this stack deploy into. */
export const namespace = config.require('namespace');

/**
 * The namespace tasks' sandboxes run in, which the foundation creates beside the environment's,
 * and lets the worker start and delete pods in.
 */
export const sandboxNamespace = `${namespace}-sandboxes`;

/** The Kubernetes service account the service's pods run as. */
export const serviceAccountName = 'service';

/** The Kubernetes service account the worker's pods run as. */
export const workerAccountName = 'worker';

const platformProjectNumber = gcp.organizations.getProjectOutput({
  projectId: platformProjectId,
}).number;

/** Pods running as a Kubernetes service account, as Workload Identity names them to IAM. */
export const podsPrincipal = (accountName: string) =>
  pulumi.interpolate`principal://iam.googleapis.com/projects/${platformProjectNumber}/locations/global/workloadIdentityPools/${platformProjectId}.svc.id.goog/subject/ns/${namespace}/sa/${accountName}`;
