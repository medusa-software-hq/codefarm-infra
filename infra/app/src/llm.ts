import * as gcp from '@pulumi/gcp';
import { podsPrincipal, serviceAccountName, workerAccountName } from './environment.ts';

// The key with which the worker asks its model, kept in Secret Manager, which the shared
// cluster's Secret Manager add-on mounts into the worker's pods

export const secretManagerApi = new gcp.projects.Service('secretmanager', {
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

// The service read it until the worker took over asking the model; it keeps reading it until the
// image that has the worker is deployed
for (const [name, accountName] of [
  ['llm-api-key-service', serviceAccountName],
  ['llm-api-key-worker', workerAccountName],
] as const) {
  new gcp.secretmanager.SecretIamMember(name, {
    secretId: llmApiKey.id,
    role: 'roles/secretmanager.secretAccessor',
    member: podsPrincipal(accountName),
  });
}
