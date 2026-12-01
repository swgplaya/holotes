# Contributing to Holotes

Use `develop` for changes to the server edition. `main` is the stable branch. Keep changes focused and use Conventional Commits in English.

## Build and test

Install Rust through rustup. The backend pins the toolchain and dependency graph. From `backend/`:

```text
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --workspace --release --locked
```

See the [README](README.md) to start the Compose stack. On Windows, `pwsh -File infra/test-postgres.ps1 -PgBin <directory>` runs the PostgreSQL integration test against a fresh cluster. With Docker Desktop on Windows, run these commands from the repository root:

```text
docker --context desktop-linux build --target verify -t holotes-foundation-verify:local -f backend/Dockerfile .
docker --context desktop-linux build --target msrv -f backend/Dockerfile .
pwsh -File backend/infra/test-compose.ps1 -VerifyImage holotes-foundation-verify:local -Rebuild
```

## Legacy comparison

The v0.2.3 financial reference is commit `e982be3d3a59739e1592fc2bca038ec8c792910c`. From the repository root, verify the release tag and create a separate checkout:

```text
git fetch origin tag v0.2.3
git rev-parse "refs/tags/v0.2.3^{commit}"
git worktree add --detach ../holotes-legacy-v0.2.3 refs/tags/v0.2.3
```

Compare the resolved commit to the reference above before running legacy code. The release includes the original Python tests and migrations. Use a fresh SQLite database and the [demo CSV](demo_data/tbank_demo_statement.csv). Its byte-level SHA-256 is `e02ba2a1d82b808b40097100afc5d75ca424f0e195f68dc07cf89b35145aa20a`. Preserve the exact input and rounding rules in regression tests.

Use synthetic data in tests, bug reports and screenshots. Keep credentials, actual statements, production databases and private backups outside Git.
