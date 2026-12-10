# Codefarm infrastructure

Codefarm's infrastructure, declared as code with Pulumi.

The `base` stack manages what Codefarm's environments share. The `app` stack is applied once per environment with the same code: to staging first, then to production.

Changes are proposed as pull requests, previewed there, and applied after merging, unless the pull request has the `skip-apply` label; running the apply workflow by hand applies anyway. Each stack has its own workflows, so a change that one stack depends on in the other needs a pull request of its own.

From scratch, each step needs the previous one:

1. The foundation creates Codefarm's projects, each environment's namespace in the organization's shared cluster, and the container for the write-back GitHub App's key.
2. An admin adds the write-back key.
3. `base` is applied.
4. `app` is applied.
5. An admin adds the versions of each environment's secrets: `database-url`, Neon's connection string; `llm-api-key`, OpenRouter's key; and `github-token`, a GitHub token that can read the repositories tasks work on, push branches to them and open pull requests.
