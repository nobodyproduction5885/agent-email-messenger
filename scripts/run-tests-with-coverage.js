const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');

const PROJECT_ROOT = process.cwd();
const COVERAGE_DIR = path.join(PROJECT_ROOT, 'coverage');
const RAW_DIR = path.join(COVERAGE_DIR, 'raw');
const SUMMARY_PATH = path.join(COVERAGE_DIR, 'coverage-summary.json');
const FINAL_PATH = path.join(COVERAGE_DIR, 'coverage-final.json');

const ensureDir = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
};

const getTestFiles = (dir) => {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...getTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
};

const markRange = (buffer, start, end) => {
  const safeStart = Math.max(0, Math.min(start, buffer.length));
  const safeEnd = Math.max(safeStart, Math.min(end, buffer.length));
  if (safeStart >= safeEnd) {
    return;
  }
  buffer.fill(1, safeStart, safeEnd);
};

const generateCoverageSummary = () => {
  const summary = {
    total: {
      lines: { total: 0, covered: 0, pct: 100 },
      statements: { total: 0, covered: 0, pct: 100 },
      functions: { total: 0, covered: 0, pct: 100 },
      branches: { total: 0, covered: 0, pct: 100 }
    },
    files: {}
  };

  const coverageByFile = new Map();

  const rawFiles = fs.existsSync(RAW_DIR)
    ? fs.readdirSync(RAW_DIR).filter(file => file.endsWith('.json'))
    : [];

  for (const file of rawFiles) {
    const data = JSON.parse(fs.readFileSync(path.join(RAW_DIR, file), 'utf8'));
    if (!Array.isArray(data.result)) {
      continue;
    }

    for (const result of data.result) {
      if (typeof result.url !== 'string' || !result.url.startsWith('file://')) {
        continue;
      }

      const filePath = fileURLToPath(result.url);
      if (!filePath.startsWith(PROJECT_ROOT)) {
        continue;
      }

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        continue;
      }

      const relativePath = path.relative(PROJECT_ROOT, filePath);
      if (!relativePath.startsWith('dist/')) {
        continue;
      }

      const source = fs.readFileSync(filePath, 'utf8');
      let fileCoverage = coverageByFile.get(filePath);
      if (!fileCoverage) {
        fileCoverage = {
          source,
          covered: new Uint8Array(source.length),
          functions: new Map(),
          branches: new Map()
        };
        coverageByFile.set(filePath, fileCoverage);
      }

      for (const fn of result.functions ?? []) {
        const key = `${fn.functionName}:${(fn.ranges ?? [])
          .map(range => `${range.startOffset}-${range.endOffset}`)
          .join(',')}`;
        const hasHits = (fn.ranges ?? []).some(range => (range?.count ?? 0) > 0);

        const existing = fileCoverage.functions.get(key) ?? false;
        fileCoverage.functions.set(key, existing || hasHits);

        for (const range of fn.ranges ?? []) {
          if (fn.isBlockCoverage) {
            const branchKey = `${range.startOffset}-${range.endOffset}`;
            const covered = (range?.count ?? 0) > 0;
            const existingBranch = fileCoverage.branches.get(branchKey) ?? false;
            fileCoverage.branches.set(branchKey, existingBranch || covered);
            if (covered) {
              markRange(fileCoverage.covered, range.startOffset ?? 0, range.endOffset ?? 0);
            }
          } else if ((range?.count ?? 0) > 0) {
            markRange(fileCoverage.covered, range.startOffset ?? 0, range.endOffset ?? 0);
          }
        }
      }
    }
  }

  for (const [filePath, fileCoverage] of coverageByFile.entries()) {
    const relPath = path.relative(PROJECT_ROOT, filePath);
    const metrics = {
      lines: { total: 0, covered: 0, pct: 100 },
      statements: { total: 0, covered: 0, pct: 100 },
      functions: { total: 0, covered: 0, pct: 100 },
      branches: { total: 0, covered: 0, pct: 100 }
    };

    const { source, covered } = fileCoverage;

    let lineStart = 0;
    for (let index = 0; index <= source.length; index++) {
      const char = source[index];
      const isLineEnd = char === '\n' || index === source.length;
      if (!isLineEnd) {
        continue;
      }

      const lineEnd = index;
      const lineContent = source.slice(lineStart, lineEnd);
      const hasCode = /\S/.test(lineContent);
      if (hasCode) {
        metrics.lines.total += 1;
        metrics.statements.total += 1;
        let isCovered = false;
        for (let pos = lineStart; pos < lineEnd; pos++) {
          if (covered[pos]) {
            isCovered = true;
            break;
          }
        }
        if (isCovered) {
          metrics.lines.covered += 1;
          metrics.statements.covered += 1;
        }
      }

      lineStart = index + 1;
    }

    metrics.functions.total = fileCoverage.functions.size;
    metrics.functions.covered = [...fileCoverage.functions.values()].filter(Boolean).length;

    metrics.branches.total = fileCoverage.branches.size;
    metrics.branches.covered = [...fileCoverage.branches.values()].filter(Boolean).length;

    const computePct = (coveredCount, totalCount) => {
      if (totalCount === 0) {
        return 100;
      }
      return (coveredCount / totalCount) * 100;
    };

    for (const key of Object.keys(metrics)) {
      const metric = metrics[key];
      metric.pct = computePct(metric.covered, metric.total);
      summary.total[key].total += metric.total;
      summary.total[key].covered += metric.covered;
    }

    summary.files[relPath] = metrics;
  }

  for (const key of Object.keys(summary.total)) {
    const metric = summary.total[key];
    metric.pct = metric.total === 0 ? 100 : (metric.covered / metric.total) * 100;
  }

  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  fs.writeFileSync(FINAL_PATH, JSON.stringify(summary, null, 2));
};

const main = () => {
  fs.rmSync(COVERAGE_DIR, { recursive: true, force: true });
  ensureDir(RAW_DIR);

  const testsDir = path.join(PROJECT_ROOT, 'tests');
  if (!fs.existsSync(testsDir)) {
    console.error('No tests directory found.');
    process.exit(1);
  }

  const testFiles = getTestFiles(testsDir);
  if (testFiles.length === 0) {
    console.error('No test files found.');
    process.exit(1);
  }

  const result = spawnSync(
    process.execPath,
    ['--test', '--experimental-test-coverage', ...testFiles],
    {
      stdio: 'inherit',
      env: { ...process.env, NODE_V8_COVERAGE: RAW_DIR }
    }
  );

  if ((result.status ?? 0) !== 0) {
    process.exit(result.status ?? 1);
  }

  generateCoverageSummary();
};

main();
