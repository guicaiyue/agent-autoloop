# agent-autoloop

改动提交前运行：

- `npm run format:check`
- `npm run typecheck`
- `npm run test:quick`（改动 `kernel/`、`protocol/`、`sim/` 时运行 `npm test`）
- PR 和推送到 `main` 的自动检查只跑 Ubuntu；合并前核对最终提交的 `check (ubuntu-latest)` 已通过。手动运行 `check` 时检查 Ubuntu、macOS 和 Windows，单独排队。
