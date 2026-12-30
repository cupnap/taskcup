# Taskcup

[![Latest release](https://img.shields.io/github/v/release/cupnap/taskcup?label=release&color=2563eb)](https://github.com/cupnap/taskcup/releases/latest)
[![Release build status](https://img.shields.io/github/actions/workflow/status/cupnap/taskcup/release.yml?event=push&label=build)](https://github.com/cupnap/taskcup/actions/workflows/release.yml)
[![Release file downloads](https://img.shields.io/github/downloads/cupnap/taskcup/total?label=downloads&color=2563eb)](https://github.com/cupnap/taskcup/releases)
[![License](https://img.shields.io/github/license/cupnap/taskcup?label=license&color=2563eb)](LICENSE)

Self-hosted issue tracking for software, business and support teams. One installation, your own server, every feature available to everyone. There are no paid editions.

[Русская версия](README.ru.md)

Try it in your browser: the [live demo](https://demo.cupnap.com/) opens a sample project of your own, with no sign-up. The project is temporary and is deleted automatically.

![Sprint board](docs/images/board.webp)

## What is inside

- **Issues and workflows**: custom fields, issue types, screens, workflow editor with conditions and approvals, components, versions, worklogs, attachments, permission schemes and issue security levels.
- **Planning**: Scrum and Kanban boards, backlog, sprints, timeline, cross-project plans, calendar, goals, releases.
- **Search and reporting**: TQL query language, saved filters and subscriptions, dashboards, agile and time reports.
- **Automation**: rule builder with triggers, conditions, branches, schedules and incoming webhooks.
- **Integrations**: GitHub, GitLab, Bitbucket and Gitea; Slack and Microsoft Teams; incoming and outgoing mail; webhooks; CRM and incident tools; extensions for VS Code, JetBrains IDEs, Gmail and Outlook.
- **Extensibility**: REST API with OpenAPI, GraphQL, an MCP server, OAuth 2.1, sandboxed plugins and a plugin SDK.
- **Administration and security**: SSO (OIDC and SAML), directory sync, two-factor sign-in and passkeys, audit log, IP allowlists, secret detection, encrypted backup and restore.
- **Import** of whole projects from Jira Cloud, Linear, YouTrack, Trello, Asana, ClickUp, monday.com, GitHub Issues, GitLab, Azure DevOps and Redmine. Taskcup then keeps picking up changes from the source. By default it writes nothing back, but you can allow it to send edits to the title, description and due date (for GitHub, only the title and description). Issues from Jira Server and Data Center can be moved through CSV. You can also import CSV and JSON files, or exports from Trac, Bugzilla and others.
- **Optional AI features** with your own OpenAI, Anthropic or Ollama endpoint. Off until an administrator configures them.

Taskcup includes a documented Jira-compatible REST API for migrations and existing clients. Open `/api/openapi.json` on your installation to see the supported routes. Issue search uses TQL.

![Backlog](docs/images/backlog.webp)

![Issue search with TQL](docs/images/search.webp)

## Installation

### Try it on your computer

You need Docker with Compose. Everything is described in one file, and the images are ready-made, so nothing is built on your computer. Take a look at the file before you start it.

```sh
curl -fLO https://github.com/cupnap/taskcup/releases/latest/download/taskcup-local.yaml
docker compose -f taskcup-local.yaml up -d
docker compose -f taskcup-local.yaml exec api setup-link
```

Open the link printed by the last command and create the first administrator. Taskcup will be at `http://localhost:8080`, and only your computer can reach it.

### Install it on a server

The installer supports Debian 12 and 13 and Ubuntu 22.04 and 24.04. Point a domain name at the server, then download the script, read it and run it.

```sh
curl -fLO https://github.com/cupnap/taskcup/releases/latest/download/install.sh
less install.sh
sudo bash ./install.sh --domain tasks.example.com --email ops@example.com
```

The script sets up the database, gets an HTTPS certificate and prints a private link to create the first administrator. If Docker is not on the server yet, the script asks before installing it. After that, you manage the server with `taskcup status`, `backup`, `restore` and `upgrade`.

A few cases need something different:

- If nginx, Caddy or Traefik already serves other sites on this server, add `--behind-proxy`. The installer will print the settings for your proxy and leave its configuration alone.
- If the server is only for your local network, give it a private name and add `--tls internal`.
- If you would rather not use Docker, download the Linux archive for your processor from the release. Taskcup will run as a set of system services.

[All options, backups and upgrades](docker/production/OPERATIONS.txt)

## Production

Production Compose pulls Taskcup images from `ghcr.io/cupnap` for Linux on x86-64 and ARM64. Set `TASKCUP_VERSION` to choose a release. Enable the `backup` profile for encrypted site archives and `extract` for secret detection in PDF and Office files.

The production instructions cover HTTPS, administrator setup, upgrades, recovery and building your own images. Deployments can also use the Helm chart and the AWS Terraform module. [Production instructions](docker/production/OPERATIONS.txt) · [Helm chart](docker/helm/taskcup) · [AWS Terraform module](docker/cloud/aws)

### Server size

| | CPU threads | Memory | Disk |
| --- | --- | --- | --- |
| A first look with `taskcup-local.yaml` | 2 | 4 GB | 10 GB |
| 50 people at the same time, 20,000 issues | 2 | 4 GB | 20 GB |
| 100 people at the same time, 100,000 issues | 4 | 8 GB | 40 GB |

The last two rows come from a load test of the production build: two copies of the API and web services, PostgreSQL and the proxy on one Linux machine with a Ryzen 9 9900X. Every simulated person opened issues, lists and searches every 2 to 8 seconds. 95% of the slowest searches finished within 0.35 seconds and the processor was about half busy. Virtual servers often have slower cores, so test your own workload. Disk space covers the program, the database and logs. Add room for attachments and backups.

## Status

Taskcup is still young: the first public release came out in December 2026. Automated tests cover permissions, upgrades and query plans on installations with 200,000 issues. It does not have a long production history yet, so keep backups and try your own workflow on a copy first.

The interface and the website come in the [15 languages used by the most websites](https://cupnap.github.io/taskcup/development/), according to W3Techs. English is the source text. AI made the translations, so corrections are welcome. Website texts are in `website/text`, one file per language; `node website/build.mjs` rebuilds the pages.

## Free for good

Taskcup will stay free and open. There will never be a paid edition, paid features or ads, and your data will never be sold. The author maintains and develops the project, together with everyone who wants to help. There is no support desk, so an answer may take a while.

## Development

You need Docker with Compose, GNU Make and `jq`. Allow 8 GB of memory and 20 GB of disk space for the first build.

```sh
git clone https://github.com/cupnap/taskcup.git
cd taskcup
make up
```

The first run writes `.env` with checkout-specific ports, a random database password, an encryption key and a one-time setup code. Open the private link printed by `make up` to create the first administrator. The browser address comes from `APP_ORIGIN`. If a port is busy, adjust `WEB_PORT` and `APP_ORIGIN` together, or change `API_PORT` and `POSTGRES_PORT` for the API and database.

For sample data, run `make seed` before creating an account. It creates four demo accounts and two empty projects. Sign in with an address printed by the command and its password from `seed.env.example`. Use these public passwords on your own computer only. Run `make down` to stop the stack and keep its data.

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
