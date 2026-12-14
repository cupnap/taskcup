# Taskcup

Self-hosted issue tracking for software, business and support teams. One installation, your own server, every feature available to everyone. There are no paid editions.

[Русская версия](README.ru.md)

![Sprint board](docs/images/board.webp)

## What is inside

- **Issues and workflows**: custom fields, issue types, screens, workflow editor with conditions and approvals, components, versions, worklogs, attachments, permission schemes and issue security levels.
- **Planning**: Scrum and Kanban boards, backlog, sprints, timeline, cross-project plans, calendar, goals, releases.
- **Search and reporting**: TQL query language, saved filters and subscriptions, dashboards, agile and time reports.
- **Automation**: rule builder with triggers, conditions, branches, schedules and incoming webhooks.
- **Integrations**: GitHub, GitLab, Bitbucket and Gitea; Slack and Microsoft Teams; incoming and outgoing mail; webhooks; CRM and incident tools; extensions for VS Code, JetBrains IDEs, Gmail and Outlook.
- **Extensibility**: REST API with OpenAPI, GraphQL, an MCP server, OAuth 2.1, sandboxed plugins and a plugin SDK.
- **Administration and security**: SSO (OIDC and SAML), directory sync, two-factor sign-in and passkeys, audit log, IP allowlists, secret detection, encrypted backup and restore.
- **Import** from CSV, JSON, Trello, Asana, monday.com, ClickUp, GitHub Issues, Redmine, Trac, Bugzilla and others. Issues from Jira, Linear and YouTrack can be moved through CSV.
- **Optional AI features** with your own OpenAI, Anthropic or Ollama endpoint. Off until an administrator configures them.

Taskcup includes a documented Jira-compatible REST API for migrations and existing clients. Open `/api/openapi.json` on your installation to see the supported routes. Issue search uses TQL.

![Backlog](docs/images/backlog.webp)

![Issue search with TQL](docs/images/search.webp)

## Quick start

You need Docker with Compose, GNU Make and `jq`. 8 GB of memory is a comfortable minimum for the first build.

```bash
git clone https://github.com/cupnap/taskcup.git
cd taskcup
make up
```

The first run creates `.env` with its own ports, a random database password, an encryption key and a one-time setup code. Open the private setup link printed by `make up` to create the first administrator. If a port is taken, change `WEB_PORT` and `APP_ORIGIN` together.

The quick start keeps Taskcup on your computer. To give other people access, follow the [production instructions for HTTPS](docker/production/OPERATIONS.txt).

To explore with demo data, run `make seed` after `make up` and before creating an account. It requires an empty user directory and creates four demo accounts and two empty projects. Sign in with an account listed by the command and its password from `seed.env.example`. Use these public passwords only on your own computer.

`make down` stops the stack and keeps your data.

## Production

Build the production images and follow [docker/production/OPERATIONS.txt](docker/production/OPERATIONS.txt) for HTTPS, replicas, upgrades, backup and recovery. Before opening access, create the first administrator from the command line or configure a private one-time setup code. A Helm chart is in [docker/helm/taskcup](docker/helm/taskcup), and an AWS Terraform module is in [docker/cloud/aws](docker/cloud/aws).

The production Compose file and the Helm chart run the main services only. Encrypted site archives and secret detection inside PDF and Office files need additional services, which are defined in [compose.yaml](compose.yaml).

### Server size

| | CPU threads | Memory | Disk |
| --- | --- | --- | --- |
| A first look with `make up` | 4 | 8 GB | 20 GB |
| 50 people at the same time, 20,000 issues | 2 | 4 GB | 20 GB |
| 100 people at the same time, 100,000 issues | 4 | 8 GB | 40 GB |

The last two rows come from a load test of the production build: two copies of the API and web services, PostgreSQL and the proxy on one Linux machine with a Ryzen 9 9900X. Every simulated person opened issues, lists and searches every 2 to 8 seconds. 95% of the slowest searches finished within 0.35 seconds and the processor was about half busy. Virtual servers often have slower cores, so test your own workload. Disk space covers the program, the database and logs. Add room for attachments and backups.

## Status

1.0.0 is the first public release. Automated tests cover permissions, upgrades and query plans on installations with 200,000 issues. It does not have a long production history yet, so keep backups and try your own workflow on a copy first.

The interface and the website come in the [15 languages used by the most websites](https://cupnap.github.io/taskcup/development/), according to W3Techs. English is the source text. AI made the translations, so corrections are welcome. Website texts are in `website/text`, one file per language; `node website/build.mjs` rebuilds the pages.

## Free for good

Taskcup will stay free and open. There will never be a paid edition, paid features or ads, and your data will never be sold. The author maintains and develops the project, together with everyone who wants to help. There is no support desk, so an answer may take a while.

## Development

Taskcup was designed by a person who has worked in commercial software development for more than 20 years and who set the architecture, the rules for the code and the way everything is tested. AI was the tool: agents wrote the code, the tests and the translations to those requirements. The page [How Taskcup is built](https://cupnap.github.io/taskcup/development/) shows who did what, which models worked on it and what the tests check.

```bash
make install
make lint
make typecheck
make test-unit
make test-api
make test-e2e
```

The server is NestJS with PostgreSQL 17, the interface is React. See [CONTRIBUTING.md](CONTRIBUTING.md) before sending a change and [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

Copyright © 2026 Cupnap

[GNU Affero General Public License v3.0](LICENSE). If you change Taskcup and let people use it over a network, you must offer them your source code. If you pass copies on to others, modified or not, include the source as well.

The plugin SDK in `packages/sdk` and the samples in `examples` use the MIT license. The Loom plugin downloads the Loom record SDK at build time, and that SDK has its own license.

Taskcup is an independent project. Product names belong to their owners, and their mention does not imply endorsement.
