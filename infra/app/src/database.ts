import * as gcp from '@pulumi/gcp';
import { podsPrincipal, serviceAccountName, workerAccountName } from './environment.ts';
import { secretManagerApi } from './llm.ts';

// Where the service and the worker keep the conversations: a Neon project of the environment's
// own, outside Google Cloud, named by its URL, which the Secret Manager add-on mounts into their
// pods

/**
 * The Neon project's direct connection string, as Neon gives it
 * (`postgresql://user:password@host/database?sslmode=require`); admins add its versions by hand.
 */
export const databaseUrl = new gcp.secretmanager.Secret(
  'database-url',
  {
    secretId: 'database-url',
    replication: { userManaged: { replicas: [{ location: 'europe-central2' }] } },
  },
  { dependsOn: [secretManagerApi] },
);

new gcp.secretmanager.SecretIamMember('database-url-admins', {
  secretId: databaseUrl.id,
  role: 'roles/secretmanager.secretVersionAdder',
  member: 'group:gcp-organization-admins@medusa.software',
});

for (const [name, accountName] of [
  ['database-url-service', serviceAccountName],
  ['database-url-worker', workerAccountName],
] as const) {
  new gcp.secretmanager.SecretIamMember(name, {
    secretId: databaseUrl.id,
    role: 'roles/secretmanager.secretAccessor',
    member: podsPrincipal(accountName),
  });
}
