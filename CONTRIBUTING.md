# Contributing to Holotes

Use `develop` for changes to the server edition. `main` is the stable branch. Keep changes focused and use Conventional Commits in English.

## Build and test

Install Rust through rustup. The backend pins the toolchain and dependency graph. From `backend/`:

```text
cargo fmt --all --check
cargo check --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --workspace --release --locked
```

See the [README](README.md) to start the Compose stack. On Windows, `pwsh -File infra/test-postgres.ps1 -PgBin <directory>` runs the PostgreSQL integration test against a fresh cluster. Run the following from the repository root with Docker Desktop:

```text
docker --context desktop-linux build --target verify -t holotes-identity-verify:local -f backend/Dockerfile .
docker --context desktop-linux build --target msrv -f backend/Dockerfile .
pwsh -File backend/infra/test-compose.ps1 -VerifyImage holotes-identity-verify:local
```

For a local Linux Docker Engine, omit `--context desktop-linux` and pass `-Context default` to the PowerShell script. The Compose test owns its disposable project.

Use Node.js 24 or later. From `frontend/`:

```text
npm ci
npm run typecheck
npm run lint
npm run format:check
npm test
npm run build
npx playwright install chromium
npm run test:compose
```

The browser suite uses a disposable database, a new Compose project, and local HTTPS. Set `DOCKER_CONTEXT=desktop-linux` if Docker Desktop is installed and the active context differs. Existing local Chromium or Edge can be used via `HOLOTES_BROWSER_PATH`.

For manual HTTPS checks, get the development CA certificate from the running Compose project with `docker compose cp web:/data/caddy/pki/authorities/local/root.crt holotes-dev-ca.crt`, then use `curl --cacert holotes-dev-ca.crt https://localhost:18080/health/ready`. For interactive browser checks, import only that CA into an isolated development browser profile. The API requires the exact HTTPS origin configured on the backend.

For a community locale, create `locales/community/<locale>/` with Fluent files and a `manifest.json` containing `author` and a `sources` map from translated keys to canonical Russian source hashes. Run `npm run locales -- --catalog` from `frontend/` to get hashes and parameter signatures. Missing, stale, and invalid messages fall back to Russian. Run the test and build commands above before submitting translations.

## Legacy comparison

The v0.2.3 financial reference is commit `e982be3d3a59739e1592fc2bca038ec8c792910c`. From the repository root, verify the release tag and create a separate checkout:

```text
git fetch origin tag v0.2.3
git rev-parse "refs/tags/v0.2.3^{commit}"
git worktree add --detach ../holotes-legacy-v0.2.3 refs/tags/v0.2.3
```

Compare the resolved commit to the reference above before running legacy code. The release includes the original Python tests and migrations. Use a fresh SQLite database and the [demo CSV](demo_data/tbank_demo_statement.csv). Its byte-level SHA-256 is `e02ba2a1d82b808b40097100afc5d75ca424f0e195f68dc07cf89b35145aa20a`. Preserve the exact input and rounding rules in regression tests.

Use synthetic data in tests, bug reports and screenshots. Keep credentials, actual statements, production databases and private backups outside Git.
