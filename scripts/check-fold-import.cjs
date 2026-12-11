// Read-only pre-import check for folded-machine archive exports. Writes nothing.
//
// Usage:
//   node scripts/check-fold-import.cjs --candidate <export.json|dir> [--existing <live.json|dir>]
//
// Compares a candidate monthly archive export (for example an updated laptop export)
// against the archive already imported at the same location, and reports whether copying
// it over would be safe. With directories, every YYYY-MM.json in the candidate directory
// is compared with the same-named file in the existing directory. Exit codes:
//   0 = safe to import (initial, identical, or strictly newer/fuller)
//   1 = unsafe: older export or would shrink/drop already-imported usage
//   2 = invalid input or usage error
// Requires `npm run compile` first (loads the compiled guard from out/).
const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--candidate' || argv[i] === '--existing') {
      const value = argv[i + 1];
      // A missing value must never read as "no existing archive".
      if (value === undefined || value.startsWith('--')) {
        return undefined;
      }
      args[argv[i].slice(2)] = value;
      i++;
    } else {
      return undefined;
    }
  }
  return args.candidate ? args : undefined;
}

// Only regular files are read (no symlinks), and parse errors are reported with a fixed
// message so no file content is echoed.
function readJson(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) {
    throw new Error('not a regular file');
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('not valid JSON');
  }
}

// Archive-derived text (labels, model names) is untrusted: drop control characters before printing.
function printable(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

function listArchiveFiles(dir) {
  return fs.readdirSync(dir).filter(name => /^\d{4}-\d{2}\.json$/.test(name)).sort();
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
  console.error('Usage: node scripts/check-fold-import.cjs --candidate <file|dir> [--existing <file|dir>]');
  process.exit(2);
}

let guard;
try {
  guard = require('../out/snapshot/archiveImportGuard.js');
} catch {
  console.error('Compiled output not found. Run `npm run compile` first.');
  process.exit(2);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

if (!fs.existsSync(args.candidate)) {
  fail(`Candidate not found: ${args.candidate}`);
}
const pairs = [];
const dropped = [];
const candidateIsDir = fs.statSync(args.candidate).isDirectory();
if (args.existing === undefined) {
  console.log('NOTE: no --existing given; every candidate is treated as a first import.');
} else if (!fs.existsSync(args.existing)) {
  // A mistyped path must never read as "nothing exists yet".
  fail(`--existing was given but not found: ${args.existing}. Omit --existing for a first import.`);
} else if (fs.statSync(args.existing).isDirectory() !== candidateIsDir) {
  fail('--candidate and --existing must both be files or both be directories.');
}

if (candidateIsDir) {
  const existingDir = args.existing;
  if (existingDir !== undefined) {
    // The reader also accepts <label>/YYYY/MM.json, which this check does not compare.
    const nested = fs.readdirSync(existingDir, { withFileTypes: true }).some(entry => entry.isDirectory() && /^\d{4}$/.test(entry.name));
    if (nested) {
      fail('--existing contains a nested YYYY/MM.json layout, which this check does not support; compare files individually.');
    }
    for (const name of listArchiveFiles(existingDir)) {
      if (!fs.existsSync(path.join(args.candidate, name))) {
        dropped.push(name);
      }
    }
  }
  for (const name of listArchiveFiles(args.candidate)) {
    pairs.push({ name, candidate: path.join(args.candidate, name), existing: existingDir === undefined ? undefined : path.join(existingDir, name) });
  }
} else {
  pairs.push({ name: path.basename(args.candidate), candidate: args.candidate, existing: args.existing });
}
if (pairs.length === 0) {
  fail('No YYYY-MM.json archive files found in the candidate directory.');
}

let exitCode = 0;
for (const name of dropped) {
  console.log(`${name}: UNSAFE`);
  console.log('  - present in the existing directory but missing from the candidate directory (would be dropped).');
  exitCode = 1;
}
for (const pair of pairs) {
  let result;
  try {
    const existing = pair.existing && fs.existsSync(pair.existing) ? readJson(pair.existing) : undefined;
    result = guard.checkArchiveImport(readJson(pair.candidate), existing);
  } catch (error) {
    result = { verdict: 'invalid', reasons: [`Could not read input (${printable(error.message)}).`], growthDays: 0 };
  }
  console.log(`${pair.name}: ${result.verdict.toUpperCase()}${result.growthDays ? ` (${result.growthDays} day(s) grow)` : ''}`);
  for (const reason of result.reasons) {
    console.log(`  - ${printable(reason)}`);
  }
  if (result.verdict === 'invalid') { exitCode = Math.max(exitCode, 2); }
  else if (result.verdict === 'unsafe') { exitCode = Math.max(exitCode, 1); }
}
process.exit(exitCode);
