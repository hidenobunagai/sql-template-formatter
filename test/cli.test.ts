import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const CLI = path.join(import.meta.dir, '..', 'out', 'cli.js');
const INPUT = 'select id, name from users where tenant = ${tid} and flag = %s group by 1, 2;\n';
const FORMATTED = [
  'SELECT',
  '  id,',
  '  name',
  'FROM',
  '  users',
  'WHERE',
  '  tenant = ${tid}',
  '  AND flag = %s',
  'GROUP BY',
  '  id,',
  '  name;',
  '',
].join('\n');
const KEPT_ORDINALS = FORMATTED.replace('GROUP BY\n  id,\n  name;', 'GROUP BY\n  1,\n  2;');

function run(args: string[], cwd: string, input?: string) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input });
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-cli-'));
  writeFileSync(path.join(dir, 'unformatted.sql'), INPUT);
  writeFileSync(path.join(dir, 'formatted.sql'), FORMATTED);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('sql-template-formatter CLI', () => {
  test('formats a file to stdout', () => {
    const result = run(['unformatted.sql'], dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(FORMATTED);
  });

  test('reads stdin when no file is given', () => {
    const result = run([], dir, INPUT);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(FORMATTED);
  });

  test('"-" formats stdin explicitly and mixes with files in order', () => {
    const viaDash = run(['-'], dir, INPUT);
    expect(viaDash.status).toBe(0);
    expect(viaDash.stdout).toBe(FORMATTED);

    // The stdin entry keeps its positional place, and the multi-file
    // separator rule applies across the file/stdin boundary.
    const mixed = run(['-', 'formatted.sql'], dir, 'select 1;');
    expect(mixed.status).toBe(0);
    expect(mixed.stdout).toBe(`SELECT\n  1;\n${FORMATTED}`);

    // A repeated "-" reuses the stdin text instead of an empty second read.
    const twice = run(['-', '-'], dir, 'select 1;\n');
    expect(twice.status).toBe(0);
    expect(twice.stdout).toBe('SELECT\n  1;\nSELECT\n  1;\n');
  });

  test('--check with "-" names <stdin> and --write with "-" is rejected', () => {
    const bad = run(['--check', '-'], dir, INPUT);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('<stdin> is not formatted');

    const good = run(['--check', '-'], dir, FORMATTED);
    expect(good.status).toBe(0);

    const diff = run(['--check', '--diff', '-'], dir, INPUT);
    expect(diff.status).toBe(1);
    expect(diff.stdout).toStartWith('--- <stdin>\n+++ <stdin>\n');

    const write = run(['--write', '-'], dir, INPUT);
    expect(write.status).toBe(2);
    expect(write.stderr).toContain('--write cannot be used with "-" (stdin)');
    expect(write.stdout).toBe('');
  });

  test('--write rewrites in place and is idempotent', () => {
    const target = path.join(dir, 'write.sql');
    copyFileSync(path.join(dir, 'unformatted.sql'), target);

    expect(run(['--write', 'write.sql'], dir).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(FORMATTED);

    expect(run(['-w', 'write.sql'], dir).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(FORMATTED);
  });

  test('--check reports unformatted files with exit code 1', () => {
    const bad = run(['--check', 'unformatted.sql'], dir);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('unformatted.sql is not formatted');

    const good = run(['--check', 'formatted.sql'], dir);
    expect(good.status).toBe(0);
    expect(good.stdout).toBe('');
  });

  test('--check --diff prints a unified diff to stdout and keeps the exit codes', () => {
    writeFileSync(path.join(dir, 'almost.sql'), FORMATTED.replace('AND flag', 'and flag'));
    const result = run(['--check', '--diff', 'formatted.sql', 'almost.sql'], dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('sql-template-formatter: almost.sql is not formatted\n');
    expect(result.stdout).toBe(
      [
        '--- almost.sql',
        '+++ almost.sql',
        '@@ -5,7 +5,7 @@',
        '   users',
        ' WHERE',
        '   tenant = ${tid}',
        '-  and flag = %s',
        '+  AND flag = %s',
        ' GROUP BY',
        '   id,',
        '   name;',
        '',
      ].join('\n')
    );

    const good = run(['--check', '--diff', 'formatted.sql'], dir);
    expect(good.status).toBe(0);
    expect(good.stdout).toBe('');

    // An error still wins, without hiding the diffs of the other files.
    const mixed = run(['--check', '--diff', 'missing.sql', 'almost.sql'], dir);
    expect(mixed.status).toBe(2);
    expect(mixed.stdout).toBe(result.stdout);
  });

  test('--check without --diff prints nothing to stdout', () => {
    const result = run(['--check', 'unformatted.sql'], dir);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('sql-template-formatter: unformatted.sql is not formatted\n');
  });

  test('--check --diff works on stdin', () => {
    const bad = run(['--check', '--diff'], dir, INPUT);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toStartWith('--- <stdin>\n+++ <stdin>\n@@ -1 +1,11 @@\n-select id');

    const good = run(['--check', '--diff'], dir, FORMATTED);
    expect(good.status).toBe(0);
    expect(good.stdout).toBe('');
  });

  test('--check --diff points out CRLF line endings, which a diff does not show', () => {
    const result = run(['--check', '--diff'], dir, FORMATTED.replaceAll('\n', '\r\n'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('<stdin> uses CRLF line endings');
  });

  test('--diff without --check is rejected before any file is touched', () => {
    const target = path.join(dir, 'diff-only.sql');
    writeFileSync(target, INPUT);
    for (const args of [['--diff', 'diff-only.sql'], ['--diff', '--write', 'diff-only.sql']]) {
      const result = run(args, dir);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('--diff needs --check');
    }
    expect(readFileSync(target, 'utf8')).toBe(INPUT);
  });

  test('preserves the trailing newline through --write', () => {
    const target = path.join(dir, 'newline.sql');
    writeFileSync(target, 'select 1;\n');
    expect(run(['--write', 'newline.sql'], dir).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('SELECT\n  1;\n');
  });

  test('preserves a UTF-8 BOM through --write and --check passes on it', () => {
    const target = path.join(dir, 'bom.sql');
    writeFileSync(target, '\uFEFFselect 1;\n', 'utf8');
    expect(run(['--write', 'bom.sql'], dir).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('\uFEFFSELECT\n  1;\n');
    const check = run(['--check', 'bom.sql'], dir);
    expect(check.status).toBe(0);
    expect(check.stderr).toBe('');
  });

  test('preserves a UTF-8 BOM on stdout and stdin', () => {
    const target = path.join(dir, 'bom-stdout.sql');
    writeFileSync(target, '\uFEFFselect 1;\n', 'utf8');
    expect(run(['bom-stdout.sql'], dir).stdout).toBe('\uFEFFSELECT\n  1;\n');
    const stdin = run([], dir, '\uFEFFselect 1;\n');
    expect(stdin.status).toBe(0);
    expect(stdin.stdout).toBe('\uFEFFSELECT\n  1;\n');
  });

  test('does not add a trailing newline to a file without one', () => {
    const target = path.join(dir, 'no-newline.sql');
    writeFileSync(target, 'select 1;');
    expect(run(['--write', 'no-newline.sql'], dir).status).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('SELECT\n  1;');
  });

  test('separates multiple files on stdout when one has no trailing newline', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-stdout-sep-'));
    try {
      writeFileSync(path.join(root, 'a.sql'), 'select 1;');
      writeFileSync(path.join(root, 'b.sql'), 'select 2;');
      writeFileSync(path.join(root, 'c.sql'), 'select 3;\n');
      const pair = run(['a.sql', 'b.sql'], root);
      expect(pair.status).toBe(0);
      // No separator after the last file: output must not gain a trailing
      // newline the last file did not have.
      expect(pair.stdout).toBe('SELECT\n  1;\nSELECT\n  2;');
      const triple = run(['a.sql', 'c.sql', 'b.sql'], root);
      expect(triple.status).toBe(0);
      expect(triple.stdout).toBe('SELECT\n  1;\nSELECT\n  3;\nSELECT\n  2;');
      const single = run(['a.sql'], root);
      expect(single.status).toBe(0);
      expect(single.stdout).toBe('SELECT\n  1;');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('--no-ordinals keeps GROUP BY ordinals', () => {
    const result = run(['--no-ordinals', 'unformatted.sql'], dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(KEPT_ORDINALS);
  });

  test('--comma-position before leads the wrapped line with the comma', () => {
    const LEADING = FORMATTED.replace('  id,\n  name\n', '  id\n  , name\n').replace(
      '  id,\n  name;',
      '  id\n  , name;'
    );
    const result = run(['--comma-position', 'before', 'unformatted.sql'], dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(LEADING);

    const configRoot = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-comma-'));
    try {
      writeFileSync(path.join(configRoot, '.sql-formatter.json'), JSON.stringify({ commaPosition: 'before' }));
      writeFileSync(path.join(configRoot, 'q.sql'), INPUT);
      const fromConfig = run(['q.sql'], configRoot);
      expect(fromConfig.status).toBe(0);
      expect(fromConfig.stdout).toBe(LEADING);
    } finally {
      rmSync(configRoot, { recursive: true, force: true });
    }
  });

  test('--keep-functions-inline keeps CASE inside a function on one line', () => {
    const input = 'select count(case when a then 1 else 0 end) as n from t;\n';
    const joined = run(['--keep-functions-inline'], dir, input);
    expect(joined.status).toBe(0);
    expect(joined.stdout).toBe('SELECT\n  count(CASE WHEN a THEN 1 ELSE 0 END) AS n\nFROM\n  t;\n');

    const wrapped = run([], dir, input);
    expect(wrapped.status).toBe(0);
    expect(wrapped.stdout).toContain('count(\n');
  });

  test('honors .sql-formatter.json found in a parent directory', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-config-'));
    try {
      mkdirSync(path.join(root, 'nested'));
      writeFileSync(
        path.join(root, '.sql-formatter.json'),
        JSON.stringify({ language: 'mysql', keywordCase: 'lower', replaceOrdinals: false })
      );
      writeFileSync(path.join(root, 'nested', 'a.sql'), INPUT);
      const result = run(['a.sql'], path.join(root, 'nested'));
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(KEPT_ORDINALS.toLowerCase());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('accepts a UTF-8 BOM at the start of .sql-formatter.json', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-config-bom-'));
    try {
      writeFileSync(
        path.join(root, '.sql-formatter.json'),
        '\uFEFF' + JSON.stringify({ keywordCase: 'lower', replaceOrdinals: false })
      );
      writeFileSync(path.join(root, 'a.sql'), INPUT);
      const result = run(['a.sql'], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(KEPT_ORDINALS.toLowerCase());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('accepts a UTF-8 BOM in a config file passed via --config', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-config-bom-explicit-'));
    try {
      const configPath = path.join(root, 'custom-config.json');
      writeFileSync(configPath, '\uFEFF' + JSON.stringify({ keywordCase: 'lower' }));
      writeFileSync(path.join(root, 'a.sql'), 'select 1;\n');
      const result = run(['--config', configPath, 'a.sql'], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('select\n  1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a BOM config still rejects unknown keys and invalid JSON', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-config-bom-invalid-'));
    try {
      const configPath = path.join(root, '.sql-formatter.json');
      writeFileSync(path.join(root, 'a.sql'), 'select 1;\n');
      writeFileSync(configPath, '\uFEFF' + JSON.stringify({ keywordcase: 'lower' }));
      const unknown = run(['a.sql'], root);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain(configPath);
      expect(unknown.stderr).toContain('keywordcase');
      writeFileSync(configPath, '\uFEFF{not json');
      const invalid = run(['a.sql'], root);
      expect(invalid.status).toBe(2);
      expect(invalid.stderr).toContain(`cannot read config ${configPath}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('reports an unknown dialect with exit code 2', () => {
    const result = run(['--dialect', 'nope', 'unformatted.sql'], dir);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('sql-template-formatter: invalid dialect "nope"');
  });

  test('rejects option values that would corrupt the output', () => {
    for (const args of [
      ['-k', 'shout'],
      ['--comma-position', 'leading'],
      ['--tab-width', 'abc'],
      ['--tab-width', '0'],
    ]) {
      const result = run([...args, '--write', 'formatted.sql'], dir);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('sql-template-formatter: invalid');
      expect(readFileSync(path.join(dir, 'formatted.sql'), 'utf8')).toBe(FORMATTED);
    }
  });

  test('a missing file is an error (2), not an unformatted file (1)', () => {
    const result = run(['--check', 'formatted.sql', 'missing.sql', 'unformatted.sql'], dir);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('sql-template-formatter: missing.sql: ENOENT');
    expect(result.stderr).toContain('unformatted.sql is not formatted');
    expect(result.stderr).not.toContain('    at ');
  });

  test('a stdin parse error exits 2 without a stack trace', () => {
    const result = run([], dir, "select 'abc;");
    expect(result.status).toBe(2);
    expect(result.stderr).toStartWith('sql-template-formatter: <stdin>: ');
    expect(result.stderr).not.toContain('    at ');
  });

  test('uses the config nearest to each file, not to the working directory', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-perfile-'));
    try {
      mkdirSync(path.join(root, 'lower'));
      writeFileSync(path.join(root, 'lower', '.sql-formatter.json'), JSON.stringify({ keywordCase: 'lower' }));
      writeFileSync(path.join(root, 'lower', 'q.sql'), 'select 1;\n');
      writeFileSync(path.join(root, 'q.sql'), 'select 1;\n');
      const result = run(['lower/q.sql', 'q.sql'], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('select\n  1;\nSELECT\n  1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('--named-prefix and namedPrefixes enable named parameters', () => {
    const input = 'select x::text from t where id = :id;\n';
    const expected = 'SELECT\n  x::text\nFROM\n  t\nWHERE\n  id = :id;\n';
    const flag = run(['--named-prefix', ':'], dir, input);
    expect(flag.status).toBe(0);
    expect(flag.stdout).toBe(expected);

    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-named-'));
    try {
      writeFileSync(path.join(root, '.sql-formatter.json'), JSON.stringify({ namedPrefixes: [':'] }));
      const fromConfig = run([], root, input);
      expect(fromConfig.status).toBe(0);
      expect(fromConfig.stdout).toBe(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('checks every file\'s config before rewriting any file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-preflight-'));
    try {
      mkdirSync(path.join(root, 'bad'));
      writeFileSync(path.join(root, 'bad', '.sql-formatter.json'), JSON.stringify({ keywordCase: 'shout' }));
      writeFileSync(path.join(root, 'a.sql'), 'select 1;\n');
      writeFileSync(path.join(root, 'bad', 'b.sql'), 'select 2;\n');
      const result = run(['--write', 'a.sql', 'bad/b.sql'], root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`${path.join('bad', '.sql-formatter.json')}: invalid keywordCase "shout"`);
      expect(readFileSync(path.join(root, 'a.sql'), 'utf8')).toBe('select 1;\n');
      expect(readFileSync(path.join(root, 'bad', 'b.sql'), 'utf8')).toBe('select 2;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects a pattern that only matches empty mid-input before rewriting any file', () => {
    // The review case from #2: `(?<=a)(?=b)` passes any sample-input probe and
    // only matches empty inside "ab" in the second file.
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-empty-'));
    try {
      mkdirSync(path.join(root, 'bad'));
      writeFileSync(
        path.join(root, 'bad', '.sql-formatter.json'),
        JSON.stringify({ placeholderPatterns: ['(?<=a)(?=b)'] })
      );
      writeFileSync(path.join(root, 'a.sql'), 'select 1;\n');
      writeFileSync(path.join(root, 'bad', 'b.sql'), 'select ab;\n');
      const result = run(['--write', 'a.sql', 'bad/b.sql'], root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('it can match an empty string');
      expect(readFileSync(path.join(root, 'a.sql'), 'utf8')).toBe('select 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('--check and --write together are rejected before any file is touched', () => {
    const target = path.join(dir, 'conflict.sql');
    writeFileSync(target, INPUT);
    const result = run(['--check', '--write', 'conflict.sql'], dir);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--check and --write cannot be used together');
    expect(readFileSync(target, 'utf8')).toBe(INPUT);

    const fromStdin = run(['--check', '--write'], dir, INPUT);
    expect(fromStdin.status).toBe(2);
    expect(fromStdin.stderr).toContain('--check and --write cannot be used together');
    expect(fromStdin.stdout).toBe('');
  });

  test('--write without a file fails', () => {
    const result = run(['--write'], dir, INPUT);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--write needs at least one file');
  });

  test('rejects unknown top-level keys in .sql-formatter.json before rewriting any file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-unknown-key-'));
    try {
      const configPath = path.join(root, '.sql-formatter.json');
      writeFileSync(configPath, JSON.stringify({ keywordcase: 'lower' }));
      const sqlFile = path.join(root, 'query.sql');
      writeFileSync(sqlFile, 'select 1;\n');
      const result = run(['--write', 'query.sql'], root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).toContain('keywordcase');
      expect(readFileSync(sqlFile, 'utf8')).toBe('select 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects unknown keys in a config file explicitly passed via --config', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-explicit-config-'));
    try {
      const configPath = path.join(root, 'custom-config.json');
      writeFileSync(configPath, JSON.stringify({ unknownOption: true }));
      const sqlFile = path.join(root, 'query.sql');
      writeFileSync(sqlFile, 'select 1;\n');
      const result = run(['--config', configPath, '--write', 'query.sql'], root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).toContain('unknownOption');
      expect(readFileSync(sqlFile, 'utf8')).toBe('select 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects unknown subkeys under paramTypes in config', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-paramtypes-subkey-'));
    try {
      const configPath = path.join(root, '.sql-formatter.json');
      writeFileSync(configPath, JSON.stringify({ paramTypes: { invalidSubKey: [] } }));
      const sqlFile = path.join(root, 'query.sql');
      writeFileSync(sqlFile, 'select 1;\n');
      const result = run(['--write', 'query.sql'], root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).toContain('invalidSubKey');
      expect(readFileSync(sqlFile, 'utf8')).toBe('select 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects unknown keys inside a paramTypes.custom entry', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-custom-entry-key-'));
    try {
      const configPath = path.join(root, '.sql-formatter.json');
      writeFileSync(
        configPath,
        JSON.stringify({ paramTypes: { custom: [{ regex: '\\$foo', regx: '\\$bar' }] } })
      );
      const sqlFile = path.join(root, 'query.sql');
      writeFileSync(sqlFile, 'select 1;\n');
      const result = run(['--write', 'query.sql'], root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).toContain('regx');
      expect(readFileSync(sqlFile, 'utf8')).toBe('select 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('accepts all valid configuration keys in .sql-formatter.json', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-all-keys-'));
    try {
      writeFileSync(
        path.join(root, '.sql-formatter.json'),
        JSON.stringify({
          language: 'postgresql',
          keywordCase: 'upper',
          tabWidth: 2,
          useTabs: false,
          paramTypes: { custom: [{ regex: '\\$foo' }], named: [':'] },
          placeholderPatterns: ['\\$\\{[^}]+\\}'],
          namedPrefixes: [':'],
          replaceOrdinals: true,
          commaPosition: 'after',
          keepFunctionsInline: false,
        })
      );
      const sqlFile = path.join(root, 'query.sql');
      writeFileSync(sqlFile, 'select 1;\n');
      const result = run(['query.sql'], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('SELECT\n  1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects unknown keys in config when reading from stdin', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-stdin-unknown-'));
    try {
      const configPath = path.join(root, '.sql-formatter.json');
      writeFileSync(configPath, JSON.stringify({ typoKey: 'val' }));
      const result = run([], root, 'select 1;\n');
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).toContain('typoKey');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects non-object configuration and invalid option types before rewriting any file', () => {
    const cases: Array<{ name: string; config: unknown; expectedKey?: string; expectedText?: string }> = [
      {
        name: 'top-level array',
        config: [{ language: 'postgresql' }],
        expectedText: 'config must be a JSON object',
      },
      {
        name: 'replaceOrdinals as string',
        config: { replaceOrdinals: 'false' },
        expectedKey: 'replaceOrdinals',
      },
      {
        name: 'tabWidth as string',
        config: { tabWidth: '2' },
        expectedKey: 'tabWidth',
      },
      {
        name: 'placeholderPatterns as string',
        config: { placeholderPatterns: '\\$\\{[^}]+\\}' },
        expectedKey: 'placeholderPatterns',
      },
      {
        name: 'placeholderPatterns element as number',
        config: { placeholderPatterns: [123] },
        expectedKey: 'placeholderPatterns',
      },
      {
        name: 'paramTypes.custom element without regex string',
        config: { paramTypes: { custom: [{ notRegex: 'abc' }] } },
        expectedKey: 'paramTypes.custom',
      },
      {
        name: 'paramTypes.custom element as non-object',
        config: { paramTypes: { custom: ['not-an-object'] } },
        expectedKey: 'paramTypes.custom',
      },
      {
        name: 'paramTypes.named as string (not array)',
        config: { paramTypes: { named: ':' } },
        expectedKey: 'paramTypes.named',
      },
    ];

    for (const c of cases) {
      const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-type-check-'));
      try {
        const configPath = path.join(root, '.sql-formatter.json');
        writeFileSync(configPath, JSON.stringify(c.config));
        const sqlFile = path.join(root, 'query.sql');
        const initialSql = 'select 1;\n';
        writeFileSync(sqlFile, initialSql);
        const result = run(['--write', 'query.sql'], root);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(configPath);
        if (c.expectedKey) {
          expect(result.stderr).toContain(c.expectedKey);
        }
        if (c.expectedText) {
          expect(result.stderr).toContain(c.expectedText);
        }
        expect(readFileSync(sqlFile, 'utf8')).toBe(initialSql);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test('an explicit empty placeholderPatterns disables placeholder protection', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-empty-patterns-'));
    try {
      const input = 'select * from t where flag = %s;\n';
      // With the default patterns %s survives untouched; with [] it is plain
      // SQL, so % is the modulo operator and s a column name.
      const expected = 'SELECT\n  *\nFROM\n  t\nWHERE\n  flag = % s;\n';
      writeFileSync(path.join(root, '.sql-formatter.json'), JSON.stringify({ placeholderPatterns: [] }));
      writeFileSync(path.join(root, 'q.sql'), input);
      const result = run(['q.sql'], root);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(expected);

      const customRoot = mkdtempSync(path.join(tmpdir(), 'sql-template-formatter-empty-custom-'));
      try {
        writeFileSync(
          path.join(customRoot, '.sql-formatter.json'),
          JSON.stringify({ paramTypes: { custom: [] } })
        );
        writeFileSync(path.join(customRoot, 'q.sql'), input);
        const fromCustom = run(['q.sql'], customRoot);
        expect(fromCustom.status).toBe(0);
        expect(fromCustom.stdout).toBe(expected);
      } finally {
        rmSync(customRoot, { recursive: true, force: true });
      }

      // The same input without any config still gets the default protection.
      const plain = run([], dir, input);
      expect(plain.status).toBe(0);
      expect(plain.stdout).toContain('flag = %s');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('--version prints the package version', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(import.meta.dir, '..', 'package.json'), 'utf8')
    ) as { version: string };
    const result = run(['--version'], dir);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(pkg.version);
  });
});
