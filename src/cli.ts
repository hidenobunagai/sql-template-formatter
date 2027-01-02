#!/usr/bin/env node
/**
 * Command-line interface for SQL Template Formatter.
 *
 * Formats `.sql` files (or stdin) containing template placeholders, reusing the
 * exact same core as the VS Code extension (`src/format.ts`).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError as SqlFormatterConfigError } from 'sql-formatter';
import { unifiedDiff } from './diff';
import {
  ConfigError,
  DEFAULT_PLACEHOLDER_PATTERNS,
  formatSql,
  validateConfig,
  type EditorOptions,
  type FormatterConfig,
} from './format';

const CONFIG_FILENAME = '.sql-formatter.json';

const ALLOWED_CONFIG_KEYS = new Set([
  'language',
  'keywordCase',
  'tabWidth',
  'useTabs',
  'paramTypes',
  'placeholderPatterns',
  'namedPrefixes',
  'replaceOrdinals',
  'commaPosition',
  'keepFunctionsInline',
]);

const ALLOWED_PARAM_TYPES_KEYS = new Set(['custom', 'named']);

interface FileConfig {
  language?: string;
  keywordCase?: string;
  tabWidth?: number;
  useTabs?: boolean;
  replaceOrdinals?: boolean;
  commaPosition?: string;
  keepFunctionsInline?: boolean;
  placeholderPatterns?: string[];
  namedPrefixes?: string[];
  paramTypes?: { custom?: Array<{ regex: string }>; named?: string[] };
}

const USAGE = `Usage: sql-template-formatter [options] [files...]

Formats SQL with template placeholders (\${var}, {{ var }}, %s, %(name)s) kept intact.
Reads stdin and writes stdout when no files are given, or for a file named "-".

Options:
  -w, --write              Rewrite files in place (cannot be combined with --check)
      --check              Exit 1 if any input is not already formatted (cannot be combined with --write)
      --diff               With --check, print a unified diff of what would change to stdout
  -l, --dialect <name>     SQL dialect (default: postgresql)
  -k, --keyword-case <c>   upper | lower | preserve (default: upper)
      --no-ordinals        Keep GROUP BY 1 / ORDER BY 1 ordinals as-is
      --comma-position <p> after | before (default: after)
      --keep-functions-inline  Keep SUM(...) / COUNT(CASE ...) on one line
      --named-prefix <p>   Named parameter prefix (: | @ | $), repeatable
      --tab-width <n>      Indent width (default: 2)
      --tabs               Indent with tabs
  -c, --config <file>      Config JSON (default: the ${CONFIG_FILENAME} nearest to
                           each file, or to the working directory for stdin)
  -h, --help               Show this help
      --version            Show version`;

/** Path of the nearest `.sql-formatter.json` at or above `startDir`, if any. */
function findConfigPath(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, CONFIG_FILENAME);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CONFIG_KEY_TYPES: Record<string, { check: (v: unknown) => boolean; expected: string }> = {
  language: { check: (v) => typeof v === 'string', expected: 'a string' },
  keywordCase: { check: (v) => typeof v === 'string', expected: 'a string' },
  commaPosition: { check: (v) => typeof v === 'string', expected: 'a string' },
  tabWidth: { check: (v) => typeof v === 'number', expected: 'a number' },
  useTabs: { check: (v) => typeof v === 'boolean', expected: 'a boolean' },
  replaceOrdinals: { check: (v) => typeof v === 'boolean', expected: 'a boolean' },
  keepFunctionsInline: { check: (v) => typeof v === 'boolean', expected: 'a boolean' },
  placeholderPatterns: {
    check: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
    expected: 'an array of strings',
  },
  namedPrefixes: {
    check: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
    expected: 'an array of strings',
  },
  paramTypes: {
    check: isPlainObject,
    expected: 'an object',
  },
};

function readConfig(file: string): FileConfig {
  let parsed: unknown;
  try {
    // A UTF-8 BOM is not JSON either: the same Windows / SQL Server tools
    // whose BOM the formatter preserves in .sql files also write config
    // files with one, and JSON.parse rejects it as an unexpected token, so
    // every run failed with exit code 2 before any file was formatted.
    // Strip a single leading BOM before parsing; a BOM anywhere else, and
    // any other invalid JSON, still fails below as before.
    const text = readFileSync(file, 'utf8');
    parsed = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
  } catch (err) {
    throw new Error(`cannot read config ${file}: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${file}: config must be a JSON object`);
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new Error(`${file}: unknown key "${key}" in config`);
    }
  }
  for (const [key, validator] of Object.entries(CONFIG_KEY_TYPES)) {
    const value = parsed[key];
    if (value !== undefined && !validator.check(value)) {
      throw new Error(`${file}: "${key}" must be ${validator.expected}`);
    }
  }
  const paramTypes = parsed.paramTypes;
  if (paramTypes !== undefined) {
    const pt = paramTypes as Record<string, unknown>;
    for (const key of Object.keys(pt)) {
      if (!ALLOWED_PARAM_TYPES_KEYS.has(key)) {
        throw new Error(`${file}: unknown key "${key}" in paramTypes`);
      }
    }
    if (pt.custom !== undefined) {
      if (
        !Array.isArray(pt.custom) ||
        !pt.custom.every(
          (item) => isPlainObject(item) && typeof item.regex === 'string'
        )
      ) {
        throw new Error(`${file}: "paramTypes.custom" must be an array of objects with a regex string`);
      }
      // A custom entry is an object too, so the "any unknown key is
      // rejected" rule applies inside it as well: an extra key (a typo, or
      // a sql-formatter API option such as "key" that JSON cannot express)
      // used to be silently ignored while the entry looked applied.
      for (const item of pt.custom as Array<Record<string, unknown>>) {
        for (const key of Object.keys(item)) {
          if (key !== 'regex') {
            throw new Error(`${file}: unknown key "${key}" in paramTypes.custom`);
          }
        }
      }
    }
    if (pt.named !== undefined) {
      if (!Array.isArray(pt.named) || !pt.named.every((item) => typeof item === 'string')) {
        throw new Error(`${file}: "paramTypes.named" must be an array of strings`);
      }
    }
  }
  return parsed as FileConfig;
}

function buildConfig(
  fileConfig: FileConfig,
  values: Record<string, unknown>
): FormatterConfig {
  // An explicitly empty array is a choice, not an omission: the extension
  // treats placeholderPatterns: [] as "no placeholders", so the CLI must too.
  // Falling back to the defaults for [] would silently re-enable the very
  // protection the user turned off. Only a config that sets neither key gets
  // the defaults.
  const fromFile = fileConfig.placeholderPatterns ?? fileConfig.paramTypes?.custom?.map((p) => p.regex);
  return {
    dialect: (values.dialect as string) ?? fileConfig.language ?? 'postgresql',
    placeholderPatterns: fromFile ?? DEFAULT_PLACEHOLDER_PATTERNS,
    namedPrefixes:
      (values['named-prefix'] as string[] | undefined) ??
      fileConfig.namedPrefixes ??
      fileConfig.paramTypes?.named ??
      [],
    keywordCase: (values['keyword-case'] as string) ?? fileConfig.keywordCase ?? 'upper',
    replaceOrdinals: !values['no-ordinals'] && (fileConfig.replaceOrdinals ?? true),
    commaPosition: (values['comma-position'] as string) ?? fileConfig.commaPosition ?? 'after',
    keepFunctionsInline:
      values['keep-functions-inline'] === true || (fileConfig.keepFunctionsInline ?? false),
  };
}

/**
 * Print the diff to stdout; the messages of --check stay on stderr, so stdout
 * is a clean patch.
 */
function printDiff(label: string, input: string, output: string): void {
  // A CR is invisible in most logs, which would leave a diff whose removed and
  // added lines look identical. Say what the difference is.
  if (input.includes('\r\n') && !output.includes('\r\n')) {
    console.error(
      `sql-template-formatter: ${label} uses CRLF line endings, so lines may differ only in that (formatted output uses LF)`
    );
  }
  process.stdout.write(unifiedDiff(label, input, output));
}

function main(): number {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        write: { type: 'boolean', short: 'w', default: false },
        check: { type: 'boolean', default: false },
        diff: { type: 'boolean', default: false },
        dialect: { type: 'string', short: 'l' },
        'keyword-case': { type: 'string', short: 'k' },
        'no-ordinals': { type: 'boolean', default: false },
        'comma-position': { type: 'string' },
        'keep-functions-inline': { type: 'boolean', default: false },
        'named-prefix': { type: 'string', multiple: true },
        'tab-width': { type: 'string' },
        tabs: { type: 'boolean', default: false },
        config: { type: 'string', short: 'c' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
  } catch (err) {
    console.error(`sql-template-formatter: ${(err as Error).message}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.version) {
    const pkg = JSON.parse(
      readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
    ) as { version: string };
    console.log(pkg.version);
    return 0;
  }
  // --check and --write ask for opposite things: checking must never rewrite,
  // and rewriting makes the check meaningless. Previously --check silently
  // won and --write was ignored, so a script expecting a rewrite got none
  // (and exit 1 looked like a plain formatting difference). Reject the
  // combination before any file is read or written.
  if (values.write && values.check) {
    console.error('sql-template-formatter: --check and --write cannot be used together');
    return 2;
  }
  // "-" names stdin, which has no file to rewrite in place: --write with it
  // would either create a literal file named "-" or silently do nothing.
  // Reject it before stdin or any file is read, like the no-file case below.
  if (values.write && positionals.includes('-')) {
    console.error('sql-template-formatter: --write cannot be used with "-" (stdin)');
    return 2;
  }

  // --diff only describes what --check found. Ignoring it elsewhere would let
  // `--diff file` print the formatted SQL as if that were the diff.
  if (values.diff && !values.check) {
    console.error('sql-template-formatter: --diff needs --check');
    return 2;
  }

  type Resolved = { config: FormatterConfig; editorOptions: EditorOptions };
  const build = (fileConfig: FileConfig): Resolved => ({
    config: buildConfig(fileConfig, values),
    editorOptions: {
      tabSize: Number(values['tab-width'] ?? fileConfig.tabWidth ?? 2),
      insertSpaces: !(values.tabs || fileConfig.useTabs === true),
    },
  });

  // Flag values are wrong for every file: report them once, before any write.
  try {
    const flagsOnly = build({});
    validateConfig(flagsOnly.config, flagsOnly.editorOptions);
  } catch (err) {
    console.error(`sql-template-formatter: ${(err as Error).message}`);
    return 2;
  }

  // Each file gets the config nearest to it (like Prettier); stdin gets the
  // one nearest to the working directory. --config overrides both. A config
  // is read and validated once; its error names the config file.
  const resolved = new Map<string, Resolved | Error>();
  const resolveFor = (dir: string): Resolved => {
    const configPath = values.config ?? findConfigPath(dir);
    const key = configPath ?? '';
    let entry = resolved.get(key);
    if (entry === undefined) {
      try {
        entry = build(configPath === undefined ? {} : readConfig(configPath));
        validateConfig(entry.config, entry.editorOptions);
      } catch (err) {
        // readConfig() already names the file; validation errors do not.
        const message = (err as Error).message;
        const named =
          configPath === undefined ||
          message.startsWith(`${configPath}:`) ||
          message.startsWith('cannot read config');
        entry = new Error(named ? message : `${configPath}: ${message}`);
      }
      resolved.set(key, entry);
    }
    if (entry instanceof Error) throw entry;
    return entry;
  };
  const format = (text: string, dir: string): string => {
    const { config, editorOptions } = resolveFor(dir);
    return formatSql(text, config, editorOptions);
  };

  if (positionals.length === 0) {
    if (values.write) {
      console.error('sql-template-formatter: --write needs at least one file');
      return 2;
    }
    let input: string;
    let output: string;
    try {
      input = readFileSync(0, 'utf8');
      output = format(input, process.cwd());
    } catch (err) {
      console.error(`sql-template-formatter: <stdin>: ${(err as Error).message}`);
      return 2;
    }
    if (values.check) {
      if (values.diff) printDiff('<stdin>', input, output);
      return output === input ? 0 : 1;
    }
    process.stdout.write(output);
    return 0;
  }

  // Preflight: resolve every file's config before formatting anything, so a
  // bad config for the last file cannot leave the earlier ones rewritten.
  // (A SQL syntax error still only shows up when its own file is formatted.)
  const configErrors = new Set<string>();
  for (const file of positionals) {
    try {
      resolveFor(file === '-' ? process.cwd() : path.dirname(file));
    } catch (err) {
      configErrors.add((err as Error).message);
    }
  }
  if (configErrors.size > 0) {
    for (const message of configErrors) console.error(`sql-template-formatter: ${message}`);
    return 2;
  }

  // Format every file before acting on any of them. A configuration error
  // (ours or sql-formatter's) anywhere aborts the whole run untouched, so it
  // can never leave earlier files rewritten; other errors (unreadable file,
  // SQL syntax) only skip their own file, like Prettier.
  type Outcome = { file: string; input: string; output: string } | { file: string; error: Error };
  // stdin can only be consumed once, so a repeated "-" reuses the same text
  // instead of reading an already-drained stream (which would look empty).
  let stdinText: string | undefined;
  const readStdin = (): string => {
    stdinText ??= readFileSync(0, 'utf8');
    return stdinText;
  };
  const outcomes: Outcome[] = positionals.map((file) => {
    // "-" is labelled <stdin> everywhere a name is printed (check messages,
    // diffs, errors), matching the no-positionals stdin path above.
    const label = file === '-' ? '<stdin>' : file;
    try {
      const input = file === '-' ? readStdin() : readFileSync(file, 'utf8');
      return {
        file: label,
        input,
        output: format(input, file === '-' ? process.cwd() : path.dirname(file)),
      };
    } catch (err) {
      return { file: label, error: err as Error };
    }
  });
  const configFailures = outcomes.filter(
    (o): o is { file: string; error: Error } =>
      'error' in o && (o.error instanceof ConfigError || o.error instanceof SqlFormatterConfigError)
  );
  if (configFailures.length > 0) {
    for (const { file, error } of configFailures) {
      console.error(`sql-template-formatter: ${file}: ${error.message}`);
    }
    return 2;
  }

  // 2 (an error) outranks 1 (unformatted): a run that could not check every
  // file must not look like it merely found formatting differences.
  let status = 0;
  // Stdout is one stream for every file: a file whose formatted output has
  // no trailing newline (preserved on purpose, see formatSql) would glue the
  // next file's first line onto its last (`1;SELECT`). Track the last byte
  // actually written so a single separator can be inserted between files --
  // never after the last one, so single-file output stays byte-identical.
  let stdoutNeedsSeparator = false;
  for (const outcome of outcomes) {
    const { file } = outcome;
    try {
      if ('error' in outcome) throw outcome.error;
      const { input, output } = outcome;
      if (values.check) {
        if (output !== input) {
          console.error(`sql-template-formatter: ${file} is not formatted`);
          if (values.diff) printDiff(file, input, output);
          status = Math.max(status, 1);
        }
      } else if (values.write) {
        if (output !== input) {
          writeFileSync(file, output);
        }
      } else {
        if (stdoutNeedsSeparator && output.length > 0) {
          process.stdout.write('\n');
        }
        process.stdout.write(output);
        if (output.length > 0) {
          stdoutNeedsSeparator = !output.endsWith('\n');
        }
      }
    } catch (err) {
      console.error(`sql-template-formatter: ${file}: ${(err as Error).message}`);
      status = 2;
    }
  }
  return status;
}

process.exitCode = main();
