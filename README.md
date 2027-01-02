# SQL Template Formatter

[![Visual Studio Marketplace Version](https://img.shields.io/visual-studio-marketplace/v/HidenobuNagai.sql-template-formatter?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=HidenobuNagai.sql-template-formatter)
[![Visual Studio Marketplace Downloads](https://img.shields.io/visual-studio-marketplace/d/HidenobuNagai.sql-template-formatter)](https://marketplace.visualstudio.com/items?itemName=HidenobuNagai.sql-template-formatter)
[![Open VSX Version](https://img.shields.io/open-vsx/v/HidenobuNagai/sql-template-formatter?label=Open%20VSX)](https://open-vsx.org/extension/HidenobuNagai/sql-template-formatter)

![SQL Template Formatter demo](https://raw.githubusercontent.com/hidenobunagai/sql-template-formatter/main/docs/demo.gif)

A VS Code extension that formats `.sql` files containing template placeholders (common in Python projects) without breaking them. Existing SQL formatters treat `${XXX}` as a syntax error; this one does not.
The same formatter also ships as a **CLI** (`npx sql-template-formatter`) for CI, pre-commit, and AI-agent hooks — it calls the identical core, so both produce byte-identical output.

## Features

- Works with `Shift+Alt+F` (Format Document), selection formatting, and `editor.formatOnSave`
- Placeholders are kept intact: `${var}` `{var}` `{{ var }}` `%s` `%(name)s`
- `GROUP BY 1, 2` / `ORDER BY 1` ordinals are replaced with the referenced column names (disable with `sqlTemplateFormatter.replaceOrdinals: false`)
- Dialect selectable: PostgreSQL (default) / BigQuery / MySQL / SQLite / Snowflake and more (all dialects supported by sql-formatter)

## How it works

Existing SQL formatters treat template placeholders (`${var}`, `{{ var }}`, `%s` …) as syntax errors and refuse to format such files. This extension avoids masking entirely: it registers the placeholder patterns with `sql-formatter` v15+ as parameter tokens (`paramTypes.custom`), so the SQL is formatted with the placeholders kept intact.

[![SQL Template Formatter Architecture](architecture.png)](architecture.html)

> 🔍 **[Open Interactive Architecture Diagram](architecture.html)** — Explore components, guided views, and pipeline trace.


## Install

- Visual Studio Marketplace: [HidenobuNagai.sql-template-formatter](https://marketplace.visualstudio.com/items?itemName=HidenobuNagai.sql-template-formatter)
- Open VSX (VSCodium etc.): [HidenobuNagai/sql-template-formatter](https://open-vsx.org/extension/HidenobuNagai/sql-template-formatter)
- From VSIX: run `bun run package`, then in VS Code go to Extensions view → `...` → `Install from VSIX...`

This extension conflicts with other SQL formatter extensions. When using it, set it as the default formatter in settings.json and disable the others:

```json
{
  "[sql]": {
    "editor.defaultFormatter": "HidenobuNagai.sql-template-formatter",
    "editor.formatOnSave": true
  }
}
```

## CLI

Same formatter, no editor required — useful in CI, pre-commit, and AI-agent hooks.

```bash
npx sql-template-formatter query.sql              # file → stdout
npx sql-template-formatter --write query.sql      # rewrite in place
npx sql-template-formatter < query.sql            # stdin → stdout (an explicit `-` file argument also means stdin, and can be mixed with files)
npx sql-template-formatter --check sql/*.sql      # exit 1 if not formatted (CI)
npx sql-template-formatter --check --diff sql/*.sql  # ...and show what would change

# pre-commit / agent hook (GNU xargs): format only the .sql files that changed
git diff --name-only --diff-filter=ACM -- '*.sql' | xargs -r sql-template-formatter --write
```

| Option | Description |
|---|---|
| `-w`, `--write` | Rewrite files in place (cannot be combined with `--check`) |
| `--check` | Exit 1 if any input is not already formatted (cannot be combined with `--write`) |
| `--diff` | With `--check`, print a unified diff of what would change to stdout |
| `-l`, `--dialect <name>` | SQL dialect (default: `postgresql`) |
| `-k`, `--keyword-case <c>` | `upper` / `lower` / `preserve` (default: `upper`) |
| `--no-ordinals` | Keep `GROUP BY 1` / `ORDER BY 1` as-is |
| `--comma-position <p>` | `after` (default) keeps a wrapping comma at the end of the previous line; `before` moves it to the start of the next line |
| `--keep-functions-inline` | Keep `SUM(...)` / `COUNT(CASE ... END)` on one line instead of breaking their arguments |
| `--named-prefix <p>` | Named parameter prefix (`:`, `@`, or `$`); repeat for several. Same as the extension's `namedPrefixes` |
| `--tab-width <n>`, `--tabs` | Indentation (default: 2 spaces) |
| `-c`, `--config <file>` | Config JSON (default: the `.sql-formatter.json` nearest to each file) |
| `-h`, `--help`, `--version` | |

Each file is formatted with the `.sql-formatter.json` nearest to it (searching its directory and then each parent, like Prettier); stdin uses the one nearest to the working directory. It accepts the standard `sql-formatter` keys (`language`, `keywordCase`, `tabWidth`, `useTabs`, `paramTypes.custom`, `paramTypes.named`) plus `placeholderPatterns`, `namedPrefixes`, `replaceOrdinals`, `commaPosition`, and `keepFunctionsInline`:

```json
{
  "language": "postgresql",
  "keywordCase": "upper",
  "placeholderPatterns": ["\\$\\{[^}]+\\}", "\\{\\{[\\s\\S]*?\\}\\}", "\\{[^{}]*\\}", "%\\([^)]*\\)s", "%s(?![A-Za-z0-9_])"],
  "replaceOrdinals": true,
  "commaPosition": "after",
  "keepFunctionsInline": false
}
```

When neither `placeholderPatterns` nor `paramTypes.custom` is set, the extension's five default patterns apply, so placeholders survive untouched. Setting either one to an empty array explicitly disables placeholder protection instead: `%s`, `{...}` and friends are then treated as ordinary SQL. The CLI does not read VS Code's `settings.json`; its defaults match the extension's defaults (`postgresql` + `upper` + ordinals replaced), and every extension setting has a CLI flag or config key, so equal settings give byte-identical output. Any unknown key in a configuration file is rejected with exit code 2 before formatting begins, leaving files untouched. A leading UTF-8 BOM in a configuration file is accepted (it is stripped before the JSON is parsed), so a config saved by a Windows editor that adds one works the same as one without. Option values with unexpected types, as well as configurations that are not JSON objects, are likewise rejected with exit code 2 naming the file and key.

Exit codes: `0` success, `1` `--check` found an unformatted input, `2` an error (bad option or config, unreadable file, unparsable SQL). When both happen, `2` wins.

`--check` names each unformatted file on stderr. Adding `--diff` also prints what formatting would change, so a CI log is enough to see the problem; the exit codes stay the same. The diff goes to stdout on its own, so it can be saved and applied from the same directory with `git apply -p0` or `patch -p0`:

```diff
--- report.sql
+++ report.sql
@@ -5,7 +5,7 @@
   users
 WHERE
   tenant = ${tid}
-  and flag = %s
+  AND flag = %s
 GROUP BY
   id,
   name;
```

When several files are formatted to stdout, they share one stream, so a single newline is inserted between two files' outputs when the previous one does not end with one — otherwise the next file's first line would glue onto the previous file's last line (`1;SELECT`). No newline is added after the last file. The file's final newline is **preserved**: a newline-terminated file stays newline-terminated (extra trailing blank lines collapse to one) and a file without one is left alone. `sql-formatter` re-prints the parse tree, so the last newline is restored explicitly — otherwise every run would leave a `\ No newline at end of file` diff behind and `--check` could never pass on a normal file. Line endings are normalized to LF, the same default as Prettier (`endOfLine: "lf"`). A leading UTF-8 BOM is likewise preserved: it is not SQL, so the formatter separates it before formatting and puts it back, instead of silently dropping it — a BOM file that is otherwise formatted passes `--check`, and `--write` keeps the BOM some Windows / SQL Server tools rely on to detect UTF-8.

> **Hooks:** prefer formatting at the *end* of an agent turn (`Stop`) rather than right after every file write. Rewriting a file immediately after the agent wrote it invalidates the old text it may still try to edit.

## Settings

Every setting can be set per language (`"[sql]": { … }`) and, in a multi-root workspace, per folder.

| Setting | Default | Description |
|---|---|---|
| `sqlTemplateFormatter.dialect` | `postgresql` | Dialect (postgresql, bigquery, mysql, sqlite, snowflake, etc. — any dialect sql-formatter supports). It also decides how strings and comments are read: whether `\` escapes a quote, whether `#` starts a comment |
| `sqlTemplateFormatter.placeholderPatterns` | Regexes for `${...}`, `{{...}}`, `{...}`, `%(name)s`, `%s` (5 entries) | Array of placeholder regex **strings**. **Earlier patterns take priority** |
| `sqlTemplateFormatter.namedPrefixes` | `[]` | Prefixes for named parameters: `:`, `@`, or `$` (e.g. `[":"]` for `:name` as used by SQLAlchemy `text()`, sqlite3, or python-oracledb; psycopg2's `%s` / `%(name)s` are already covered by the default placeholder patterns). PostgreSQL `::` casts keep working |
| `sqlTemplateFormatter.keywordCase` | `upper` | Keyword casing (preserve/upper/lower) |
| `sqlTemplateFormatter.replaceOrdinals` | `true` | Replace `GROUP BY`/`ORDER BY` ordinals (e.g. `1, 2`) with the referenced columns — only where the meaning provably stays the same. `GROUP BY` gets the column's expression (never its alias), `ORDER BY` a unique alias or the expression. Ordinals are left untouched when the column is `*`, a constant, a placeholder expression, an aggregate in `GROUP BY`, or an expression mentioning an output alias, and in the `ORDER BY` of a `UNION`/`EXCEPT`/`INTERSECT` |
| `sqlTemplateFormatter.commaPosition` | `after` | `after` keeps a wrapping comma at the end of the previous line; `before` moves it to the start of the next line with a space after it (`id` / `    , name`), keeping a trailing `-- comment` with its own item |
| `sqlTemplateFormatter.keepFunctionsInline` | `false` | Re-join the formatter's line breaks inside `word(...)` groups so `SUM(...)`, `COUNT(CASE … END)`, and nested calls stay on one line. Only a paren a name touches (`SUM(`) counts as a call, so CTE bodies (`AS (`), subqueries, `IN (…)`, `EXISTS (…)`, and `OVER (…)` keep their layout. Newlines inside string literals, `$$…$$` bodies, and comments are never removed |

### Customizing placeholders

```json
{
  "sqlTemplateFormatter.placeholderPatterns": [
    "\\$\\{[^}]+\\}",
    "\\{\\{[\\s\\S]*?\\}\\}",
    "\\{[^{}]*\\}",
    "%\\([^)]*\\)s",
    "%s(?![A-Za-z0-9_])",
    "@\\w+"
  ],
  "sqlTemplateFormatter.namedPrefixes": [":"]
}
```

## Notes

- The `{...}` pattern can falsely match JSON literals (e.g. `SELECT '{"a":1}'::jsonb;`). Text inside string literals is normally safe because the lexer processes strings first, but remove this pattern if you run into issues.
- Jinja2 control constructs (`{% for %}` etc.) are not supported.
- Patterns match in array order. Put Jinja2's `{{ }}` before single `{ }` (the defaults already do).
- Patterns are strings, not RegExp objects (settings.json values are always strings anyway).

## Development

```bash
bun install
bun run compile   # type-check (tsc --noEmit) + esbuild bundle into out/
bun run test      # compiles, then runs the unit tests (bun:test); the CLI tests need out/
node out/cli.js --help   # run the CLI from the build output
bun run package   # build .vsix
```

Press F5 to launch an Extension Development Host for manual testing.

## Release (maintainers)

1. Bump the version in `package.json` and tag it: `git tag vX.Y.Z` (the publish workflow refuses a tag that does not match the version, and runs the tests before publishing anything)
2. Push the tag: `.github/workflows/publish.yml` publishes to the VS Code Marketplace (VSCE), Open VSX (OVSX), and npm.
   npm uses [trusted publishing (OIDC)](https://docs.npmjs.com/trusted-publishers) — no token or repository secret; the trust relationship is registered on the package's npm settings page and must name this workflow file (`publish.yml`). Provenance attestations are attached automatically.
3. Manual alternative:
   - VS Marketplace: run `bun run publish:vsce` with `VSCE_PAT` set
     (the script is deliberately **not** named `publish`: npm runs a `publish` script as a lifecycle step of `npm publish`, so it would fire again on every npm release and fail without `VSCE_PAT`)
   - Open VSX: run `bun run publish:ovsx -p $OVSX_PAT` with `OVSX_PAT` set
   - npm: run `npm publish --access public` with `NODE_AUTH_TOKEN` set (or, from CI, rely on trusted publishing)

Never commit PATs in plain text. Manage them with dotenvx or similar.

## License

MIT
