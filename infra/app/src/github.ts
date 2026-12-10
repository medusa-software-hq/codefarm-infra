import * as gcp from '@pulumi/gcp';
import { podsPrincipal, workerAccountName } from './environment.ts';
import { secretManagerApi } from './llm.ts';

// The GitHub token with which the worker brings tasks' repositories into their sandboxes, pushes
// their work and opens their pull requests; Codefarm-wide until Git connections are its own. The
// Secret Manager add-on mounts it into the worker's pods, never into a sandbox

/** A token that can read the repositories tasks work on, push to them and open pull requests. */
export const githubToken = new gcp.secretmanager.Secret(
  'github-token',
  {
    secretId: 'github-token',
    replication: { userManaged: { replicas: [{ location: 'europe-central2' }] } },
  },
  { dependsOn: [secretManagerApi] },
);

new gcp.secretmanager.SecretIamMember('github-token-admins', {
  secretId: githubToken.id,
  role: 'roles/secretmanager.secretVersionAdder',
  member: 'group:gcp-organization-admins@medusa.software',
});

new gcp.secretmanager.SecretIamMember('github-token-worker', {
  secretId: githubToken.id,
  role: 'roles/secretmanager.secretAccessor',
  member: podsPrincipal(workerAccountName),
});
