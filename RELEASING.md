

# Releasing APAP



This document describes the release process for the Accord Project Agreement Protocol (APAP) reference implementation.



The container publishing process is automated through GitHub Actions. Publishing a GitHub Release triggers the workflow in `.github/workflows/publish.yml`.



## Before a Release



Before preparing a release:



1. Confirm the intended release commit is on `main`.

2. Ensure the CI workflows for the target commit have passed.

3. Review the changes since the previous release.

4. Agree on the release version with the repository maintainers.

5. Prepare release notes summarizing notable changes, fixes, breaking changes, and known limitations.



The repository's existing pre-release tags follow the `1.0.0-alpha.N` convention. For example, `1.0.0-alpha.7` is an existing release tag. Confirm the next version with the maintainers rather than assuming an increment.



## Validate the Release



The repository CI workflow validates the project using Node.js 22.x and 24.x.



To reproduce the main build and test steps locally:



```bash

npm ci

cd server

npm ci

cd ..

npm run build

npm test

```



The server package also builds its TypeScript application during dependency installation through its `postinstall` script.



The CI workflow additionally runs a PostgreSQL 18 schema smoke test.



## Create a GitHub Release



1. Open the [APAP releases page](https://github.com/accordproject/apap/releases).

2. Select **Draft a new release**.

3. Select the agreed release tag or create a new tag targeting the intended commit on `main`.

4. Add release notes describing the changes.

5. For alpha releases, mark the release as a pre-release.

6. Review the tag, target commit, and release notes.

7. Publish the release.



Publishing the GitHub Release triggers the automated container publishing workflow.



## Container Image Publishing



The workflow `.github/workflows/publish.yml` builds and publishes the reference implementation container image to:



`ghcr.io/accordproject/apap`



The image is built from `server/Dockerfile` for these platforms:



- `linux/amd64`

- `linux/arm64`



The workflow uses GitHub Actions and `GITHUB\_TOKEN` to authenticate with GitHub Container Registry.



### Image Tags



For stable releases, the workflow generates:



- The exact semantic version.

- The major and minor version aliases.

- The `latest` tag.

- A short commit SHA tag.



For pre-releases, the workflow publishes the exact version and commit SHA tags. It does not publish the `latest`, major, or minor aliases.



## Verify Publishing



After publishing a GitHub Release:



1. Open the repository's Actions tab.

2. Locate the \*\*Publish\*\* workflow run triggered by the release.

3. Confirm that the Docker build and push job completes successfully.

4. Verify that the expected image tags are available in the GitHub Container Registry package.



If publishing fails, inspect the workflow logs and coordinate with the repository maintainers before retrying.



## Release Process Ownership



Release version selection, approval, signing requirements, and release authorization should be confirmed with the repository maintainers.



This document describes the automated publishing behavior currently configured in the repository. It does not assume additional signing, approval, or artifact-verification procedures that are not configured in the repository.



