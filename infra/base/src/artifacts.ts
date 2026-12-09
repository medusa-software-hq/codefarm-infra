import * as gcp from '@pulumi/gcp';
import * as pulumi from '@pulumi/pulumi';
import { artifactBuilder, primaryLocation, reader } from './project.ts';

// What `codefarm` builds, which the app stack references by content: images by digest

const artifactRegistryApi = new gcp.projects.Service('artifact-registry-api', {
  service: 'artifactregistry.googleapis.com',
  disableOnDestroy: false,
});

/** The container images of Codefarm's services. */
const imagesRepository = new gcp.artifactregistry.Repository(
  'images',
  {
    repositoryId: 'images',
    location: primaryLocation,
    format: 'DOCKER',
    // A tag always names the same image, though the app stack refers to digests anyway
    dockerConfig: { immutableTags: true },
  },
  { dependsOn: [artifactRegistryApi] },
);

/** Grants the member `roles/artifactregistry.<access>` on the images repository. */
export function allowArtifactAccess(
  namePrefix: string,
  access: 'reader' | 'writer',
  member: pulumi.Input<string>,
  opts?: pulumi.CustomResourceOptions,
): void {
  new gcp.artifactregistry.RepositoryIamMember(
    `${namePrefix}-images`,
    {
      location: imagesRepository.location,
      repository: imagesRepository.name,
      role: `roles/artifactregistry.${access}`,
      member,
    },
    opts,
  );
}

allowArtifactAccess(
  'artifact-builder',
  'writer',
  pulumi.interpolate`serviceAccount:${artifactBuilder.email}`,
);

allowArtifactAccess('reader', 'reader', reader);

// The shared cluster's nodes, in the organization's Platform project, pull the services' images
allowArtifactAccess(
  'platform-cluster-node',
  'reader',
  'serviceAccount:cluster-node@ms-platform-218efaf6.iam.gserviceaccount.com',
);
