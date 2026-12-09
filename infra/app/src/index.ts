import * as cloudflare from '@pulumi/cloudflare';
import * as gcp from '@pulumi/gcp';
import * as pulumi from '@pulumi/pulumi';
import edgeApp from '../artifacts/edge-app.json' with { type: 'json' };
import frontend from '../artifacts/frontend.json' with { type: 'json' };
import { downloadArtifact } from './artifacts.ts';
import { serviceUrl } from './service.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export { serviceUrl };

export { clusterUrl } from './cluster.ts';

/** The project this stack manages, as configured for the stack. */
const project = gcp.organizations.getProjectOutput({});

export const projectNumber = project.number;

const config = new pulumi.Config();

/** The environment's Cloudflare account. */
const cloudflareAccountId = config.require('cloudflareAccountId');

/** The environment's domain, whose zone is created by hand in the account. */
const domain = config.require('domain');

const cloudflareZoneId = config.require('cloudflareZoneId');

/** The account's Zero Trust team domain, set by hand; it signs the Access tokens. */
const accessIssuer = `https://${config.require('accessTeamDomain')}`;

const hostname = `app.${domain}`;

/** The organization's OAuth client, in its Platform project; the same in every solution. */
const googleSignInClientId =
  '841776326242-ck9jaudbgasel060a339gv1gn1o8gngk.apps.googleusercontent.com';

/**
 * Signs people in with their organization's Google account. Its client secret stays out of
 * Pulumi: "Apply app" sets it right after each apply.
 */
const googleWorkspace = new cloudflare.ZeroTrustAccessIdentityProvider(
  'google-workspace',
  {
    accountId: cloudflareAccountId,
    name: 'Google Workspace',
    type: 'google-apps',
    config: {
      appsDomain: 'medusa.software',
      clientId: googleSignInClientId,
      clientSecret: 'set-after-apply',
    },
  },
  { ignoreChanges: ['config.clientSecret'] },
);

/** Anyone in the organization, the same in every solution's accounts. */
const organizationMembers = new cloudflare.ZeroTrustAccessPolicy('organization-members', {
  accountId: cloudflareAccountId,
  name: 'Organization members',
  decision: 'allow',
  includes: [{ emailDomain: { domain: 'medusa.software' } }],
});

/** Signs people in before a request reaches the Worker. */
const accessApplication = new cloudflare.ZeroTrustAccessApplication('app', {
  accountId: cloudflareAccountId,
  name: 'app',
  type: 'self_hosted',
  destinations: [{ type: 'public', uri: hostname }],
  allowedIdps: [googleWorkspace.id],
  // There is one way to sign in, so there is nothing to choose between
  autoRedirectToIdentity: true,
  policies: [{ id: organizationMembers.id, precedence: 1 }],
});

/** The app Worker's code, as `codefarm` built it. */
const appBundlePath = downloadArtifact('edge-app', edgeApp.sha256, 'worker.js');

const appBundleContent = appBundlePath.apply((path) => readFileSync(path, 'utf8'));

/** The frontend's files, as `codefarm` built and archived them. */
const frontendArchivePath = downloadArtifact('frontend', frontend.sha256, 'frontend.tar.gz');

/**
 * Where they're unpacked, for the Worker's assets. Named after the archive, so the Worker's input
 * only changes with the frontend; emptied first, in case an earlier run left files there.
 */
const frontendDirectoryPath = frontendArchivePath.apply((archivePath) => {
  const directoryPath = join(tmpdir(), `frontend-${frontend.sha256}`);
  rmSync(directoryPath, { recursive: true, force: true });
  mkdirSync(directoryPath);
  execFileSync('tar', ['-xzf', archivePath, '-C', directoryPath]);

  return directoryPath;
});

/** The app, with the frontend's files as its assets, for those Access signed in. */
const worker = new cloudflare.WorkersScript('worker', {
  accountId: cloudflareAccountId,
  // The account and the domain already name the environment
  scriptName: 'app',
  mainModule: 'worker.js',
  content: appBundleContent,
  compatibilityDate: '2026-10-01',
  assets: {
    directory: frontendDirectoryPath,
    config: {
      // Every request passes the Worker's Access check, files included
      runWorkerFirst: true,
      notFoundHandling: 'single-page-application',
    },
  },
  bindings: [
    { name: 'ACCESS_ISSUER', type: 'plain_text', text: accessIssuer },
    // Also orders the two: the application exists before the Worker serves anything
    { name: 'ACCESS_AUDIENCE', type: 'plain_text', text: accessApplication.aud },
    { name: 'ORIGIN_URL', type: 'plain_text', text: serviceUrl },
    { name: 'ASSETS', type: 'assets' },
  ],
  // Workers Logs, with a log of each invocation besides what the Worker logs
  observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
  // Kept from the deployed version: `GCP_SA_KEY`, which "Rotate app secrets" sets outside Pulumi
  keepBindings: ['secret_text'],
});

// Access guards only hostnames it knows, so the Worker's other addresses stay off
new cloudflare.WorkersScriptSubdomain('worker', {
  accountId: cloudflareAccountId,
  scriptName: worker.scriptName,
  enabled: false,
  previewsEnabled: false,
});

// Serves it at app.<domain>; Cloudflare adds the DNS record and the certificate
new cloudflare.WorkersCustomDomain('worker', {
  accountId: cloudflareAccountId,
  zoneId: cloudflareZoneId,
  hostname,
  service: worker.scriptName,
});

export const workerName = worker.scriptName;
