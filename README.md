# Holotes

[![Tests](https://github.com/swgplaya/holotes/actions/workflows/tests.yml/badge.svg?branch=develop)](https://github.com/swgplaya/holotes/actions/workflows/tests.yml)

Holotes is an open-source management accounting system for small businesses.

The name comes from the Greek _holótēs_ — wholeness: separate business information brought together in one coherent system.

The server edition uses a modular Rust application and PostgreSQL as its source of truth. It supports multiple users in one business, bank statement imports, transaction management, manual classification, automated rules, and persistent jobs.

> **Development status:** The server edition is in development on the **develop** branch. Its banking, identity, classification, and rules workflows are implemented. The stable **main** branch and the **v0.2.3** tag refer to the earlier Python/SQLite edition.

## Contents

- [Features](#features)
- [Important note](#important-note)
- [Technology stack](#technology-stack)
- [Installation](#installation)
- [Docker deployment](#docker-deployment)
- [Usage](#usage)
- [Telegram bot](#telegram-bot)
- [Backup and restore](#backup-and-restore)
- [Testing and CI](#testing-and-ci)
- [Architecture](#architecture)
- [Local data, privacy, and security](#local-data-privacy-and-security)
- [Project structure](#project-structure)
- [Current limitations](#current-limitations)
- [Roadmap](#roadmap)
- [Help add support for more banks](#help-add-support-for-more-banks)
- [Contributing](#contributing)
- [License](#license)
- [Author](#author)

## Features

### Bank data

- Import T-Business CSV statements with preview and validation
- Preserve original files and import provenance
- Link transactions to import batches and safely remove a batch without deleting transactions shared with other imports
- Avoid duplicate financial operations using stable source hashes and idempotent command receipts
- Delete unlinked transactions or clear bank data through authorized operations
- Calculate balances from signed bank operations

### Classification

- Classify each transaction independently for P&L and Cash Flow
- Include or exclude a transaction separately for each report
- Assign a distinct category to each report
- Track unclassified, partially classified, and classified decisions
- Preserve manual and partial decisions when rules are applied

### Automatic rules

- Create, edit, enable, disable, and delete classification rules
- Match transaction text and amount conditions
- Apply the first eligible active rule by priority
- Preview configuration changes before applying them
- Import and export versioned JSON configurations
- Merge or replace rule sets with validation and duplicate detection
- Run long jobs for rule application and bank clearing through persistent PostgreSQL-backed workers

### Reporting

Classification decisions for P&L and Cash Flow are stored independently. Report generation is planned.

### Payment calendar

Planned.

### Unit economics

Planned.

### Local operations

- Deploy PostgreSQL, the Rust server, and the web application with Docker Compose
- Initialize an installation and its first administrator from an interactive terminal
- Apply schema migrations as a separate service
- Download corresponding-source archives and build information from the running deployment

### Telegram bot

Planned.

### Interface

- React and TypeScript web application
- Sign-in, profile, user and session management, and audit views
- Banking, transaction, classification, and rule screens
- Russian is the canonical interface language and fallback
- Community translations can be added through locale dictionaries

## Important note

The server edition provides banking, transaction, classification, and rules workflows. Reporting, planning, and Telegram integrations are future work.

Holotes is management software. It is not statutory accounting, tax, payroll, banking, audit, or regulatory reporting software. Review financial information before using it for business decisions.

The displayed bank balance is derived from imported signed operations. It can differ from the actual bank balance when the imported history is incomplete or does not begin from a zero balance.

## Technology stack

- Rust, Tokio, and Axum
- PostgreSQL and SQLx
- TypeScript, React, and Vite
- Docker and Docker Compose
- Fluent-based localization
- GitHub Actions

## Installation

The server edition runs with Docker Compose. Docker Engine with the Compose plugin, or Docker Desktop with Compose, and an interactive terminal are required. No minimum CPU, memory, or disk specifications are published.

### 1. Clone the server branch

The default repository branch is main. Switch to develop for the server edition.

```bash
git clone https://github.com/swgplaya/holotes.git
cd holotes
git switch develop
```

### 2. Configure the environment

Copy the Compose example and set three distinct, strong passwords for the database administrator, migration role, and runtime role.

```bash
cp backend/.env.example backend/.env
```

Keep backend/.env private and out of version control.

### 3. Start the stack and initialize it

From the repository root, build and start the services:

```bash
docker compose -f backend/compose.yaml --env-file backend/.env up --build -d
```

Initialize the business, first administrator, and time zone in an interactive terminal. The command prompts for the administrator password without echoing it.

```bash
docker compose -f backend/compose.yaml --env-file backend/.env run --rm migrate initialize "Company name" admin Europe/Moscow
```

Open https://localhost:18080 and sign in. The local development TLS authority is created by the web service. Configure trust for it in a suitable local browser profile.

## Docker deployment

Compose runs PostgreSQL, a one-shot migration service, the Rust server, and the HTTPS web proxy. PostgreSQL and the server use an internal network. Only the web proxy is published, bound to loopback at 127.0.0.1:18080 by default.

### Persistent data and operations

Database contents and the web TLS authority use named Docker volumes. Check service health and review logs with:

```bash
docker compose -f backend/compose.yaml --env-file backend/.env ps
docker compose -f backend/compose.yaml --env-file backend/.env logs --tail=100
```

Stop and restart services without removing persistent volumes:

```bash
docker compose -f backend/compose.yaml --env-file backend/.env stop
docker compose -f backend/compose.yaml --env-file backend/.env start
```

A normal shutdown also preserves volumes:

```bash
docker compose -f backend/compose.yaml --env-file backend/.env down
```

Do not add --volumes when you intend to retain application data.

### Linux server operations

Docker Engine can be managed with the operating system's standard service manager. Keep the web endpoint behind an appropriately secured network edge if remote access is required. Do not expose the development Compose endpoint directly to an untrusted network.

### Upgrade an existing installation

Back up PostgreSQL before changing images or applying migrations. Test upgrades and restores against a separate copy. The repository includes an upgrade test harness, but historical two-image upgrade acceptance remains a pre-release requirement.

## Usage

### Try the demonstration data

An anonymized T-Business statement is available at demo_data/tbank_demo_statement.csv.

### Import bank transactions

Sign in as an Administrator or Editor. Upload a supported CSV, review the preview, and confirm the import. The server stores the original file and import metadata.

### Classify transactions

Set independent P&L and Cash Flow decisions, categories, and comments in the classification section.

### Create automatic rules

Create and prioritize rules in the rules section. Preview changes and import or export rule sets as versioned JSON.

### Build reports

Planned.

### Plan cash flows

Planned.

### Calculate unit economics

Planned.

## Telegram bot

Telegram integration is planned.

## Backup and restore

PostgreSQL stores financial data. Use PostgreSQL-compatible backup and restore procedures, and keep backups outside the active database volume. Verify backups in a separate environment before relying on them. Backup and restore are operator-managed.

## Testing and CI

GitHub Actions runs Rust formatting, checks, Clippy, tests, and builds. It also runs frontend type checking, linting, formatting, tests, and builds, with Docker and browser integration checks defined in the workflow.

For local development prerequisites and commands, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Architecture

### Application entry points

The Rust server exposes the public API. Database migrations and initial setup run through the server CLI in dedicated Compose invocations.

### UI layer

The React and TypeScript frontend uses the same HTTPS origin as the API. Caddy serves the interface and routes API requests to Axum.

### Business logic

The Rust domain and application crates implement exact money types, classification, rule evaluation, and authorization. HTTP handlers and PostgreSQL adapters use these application workflows.

### Persistence and schema management

PostgreSQL is the source of truth. SQLx migrations define the schema. Banking import, classification, rules, audit records, command receipts, and persistent jobs use database constraints and transactions.

### Background jobs

Workers run inside the server deployment and use PostgreSQL job state, leases, and retries. No separate message broker is required.

### Localization

Russian is the official language and fallback. User-facing strings are kept in dictionaries. Additional community translations can be added without changing business logic.

```mermaid
flowchart LR
    U[Users] -->|HTTPS| C[Caddy web proxy]
    C -->|Static UI| R[React and TypeScript]
    C -->|API requests| A[Axum server]
    A --> P[Application workflows]
    P --> D[Domain rules and exact money]
    P --> X[SQLx persistence]
    X --> PG[(PostgreSQL)]
    W[Background workers in server] --> PG
    CLI[Setup and migration CLI] --> X
```

## Local data, privacy, and security

One installation serves one business and supports multiple users. The server checks authorization for protected operations. Administrator can manage users and financial data. Editor can work with banking and classification workflows. Viewer has finance-read permissions and can manage their own profile; report views are planned.

Passwords use Argon2id. Browser sessions use secure cookies and server-side session records. Mutating requests use Origin and CSRF checks. Database roles separate bootstrap, migrations, and application runtime. PostgreSQL is not published to the host in the Compose configuration.

Money is represented in integer minor units with an explicit RUB currency. Arithmetic is checked, with wider intermediates used for accumulation. API amounts are serialized as decimal strings. Import confirmation and other financial changes use database transactions, constraints, and idempotency receipts to prevent duplicate effects and partial writes.

Keep environment files and database backups private. Do not publish user financial data, credentials, or session material.

The running web application exposes build information and a corresponding-source archive for the frontend and backend. The archive identifies its version and source hash and is served by the deployment itself. First-party code is licensed under AGPL-3.0-only. Third-party dependencies and assets retain their own licenses and notices.

## Project structure

```text
backend/crates/domain/       Financial types and domain rules
backend/crates/application/  Use cases, permissions, and application ports
backend/crates/postgres/     SQLx persistence and migrations
backend/crates/server/       Axum server, CLI, and HTTP adapters
backend/infra/               Database bootstrap and deployment support
frontend/src/                React application and API client
frontend/e2e/                 Browser integration scenarios
locales/ru/                  Canonical Russian dictionaries
locales/community/           Optional community dictionaries
demo_data/                   Anonymized import example
```

## Current limitations

The server edition remains under development. SQLite migration and restore workflows are planned.

The earlier v0.2.3 Python/SQLite release remains available under its original MIT license.

## Roadmap

The next product work is P&L reporting, followed by Cash Flow reporting. Later work includes planning, unit economics, migration and restore, and Telegram. Acceptance criteria are tracked in the project roadmap.

## Help add support for more banks

The current server import supports T-Business CSV statements. Contributions for other banks should include synthetic fixtures and validation tests. Do not contribute real customer statements.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and contribution conventions. Keep changes focused and preserve third-party notices.

## License

The first-party server edition is licensed under the GNU Affero General Public License, version 3.0 only ([AGPL-3.0-only](LICENSE)). Previously released v0.2.3 and its recipients retain the MIT terms supplied with that release. Third-party dependencies, fonts, and other bundled assets retain their own licenses and notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Author

Created by [swgplaya](https://github.com/swgplaya).
