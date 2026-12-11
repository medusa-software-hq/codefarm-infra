import * as gcp from '@pulumi/gcp';
import './database.ts';
import './github.ts';
import './llm.ts';

export { apiUrl, clusterUrl } from './cluster.ts';

/** The project this stack manages, as configured for the stack. */
const project = gcp.organizations.getProjectOutput({});

export const projectNumber = project.number;
