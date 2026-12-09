import * as gcp from '@pulumi/gcp';
import * as pulumi from '@pulumi/pulumi';
import { namespace, platformProjectId } from './cluster.ts';

// The key with which the service asks its model, kept in Secret Manager, which the shared
// cluster's Secret Manager add-on mounts into the service's pods

const project = new pulumi.Config('gcp').require('project');

/** The Kubernetes service account the service's pods run as. */
export const serviceAccountName = 'service';

const secretManagerApi = new gcp.projects.Service('secretmanager', {
  service: 'secretmanager.googleapis.com',
  disableOnDestroy: false,
});

/** The OpenRouter API key; admins add its versions by hand. */
export const llmApiKey = new gcp.secretmanager.Secret(
  'llm-api-key',
  {
    secretId: 'llm-api-key',
    replication: { userManaged: { replicas: [{ location: 'europe-central2' }] } },
  },
  { dependsOn: [secretManagerApi] },
);

new gcp.secretmanager.SecretIamMember('llm-api-key-admins', {
  secretId: llmApiKey.id,
  role: 'roles/secretmanager.secretVersionAdder',
  member: 'group:gcp-organization-admins@medusa.software',
});

const platformProjectNumber = gcp.organizations.getProjectOutput({
  projectId: platformProjectId,
}).number;

/** The service's pods, as Workload Identity names them to IAM. */
const servicePrincipal = pulumi.interpolate`principal://iam.googleapis.com/projects/${platformProjectNumber}/locations/global/workloadIdentityPools/${platformProjectId}.svc.id.goog/subject/ns/${namespace}/sa/${serviceAccountName}`;

new gcp.secretmanager.SecretIamMember('llm-api-key-service', {
  secretId: llmApiKey.id,
  role: 'roles/secretmanager.secretAccessor',
  member: servicePrincipal,
});

/** The key's latest version, as the add-on names it. */
export const llmApiKeyVersion = pulumi.interpolate`projects/${project}/secrets/llm-api-key/versions/latest`;
