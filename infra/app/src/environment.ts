import * as pulumi from '@pulumi/pulumi';

/** The organization's Platform project, which the foundation runs the shared cluster in. */
export const platformProjectId = 'ms-platform-218efaf6';

/** The environment's project, which this stack manages. */
export const project = new pulumi.Config('gcp').require('project');

const config = new pulumi.Config();

/** Where the environment is served, under the domain its certificate covers. */
export const clusterHostname = config.require('clusterHostname');

/** The environment's namespace, which the foundation creates and lets this stack deploy into. */
export const namespace = config.require('namespace');

/** The Kubernetes service account the service's pods run as. */
export const serviceAccountName = 'service';
