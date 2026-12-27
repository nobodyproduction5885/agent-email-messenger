#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const COVERAGE_DIR = path.join(process.cwd(), 'coverage');
const SUMMARY_PATH = path.join(COVERAGE_DIR, 'coverage-summary.json');
const FALLBACK_PATH = path.join(COVERAGE_DIR, 'coverage-final.json');
const THRESHOLDS = {
  lines: 0.85,
  statements: 0.85,
  functions: 0.65,
  branches: 0.65
};

function readCoverageSummary() {
  if (fs.existsSync(SUMMARY_PATH)) {
    return JSON.parse(fs.readFileSync(SUMMARY_PATH, 'utf8'));
  }
  if (fs.existsSync(FALLBACK_PATH)) {
    return JSON.parse(fs.readFileSync(FALLBACK_PATH, 'utf8'));
  }
  throw new Error('Coverage summary not found. Run `npm run test:coverage` first.');
}

function main() {
  try {
    const summary = readCoverageSummary();
    const totals = summary.total ?? summary;

    const results = {
      lines: totals.lines?.pct ?? totals.lines?.coverage ?? 0,
      statements: totals.statements?.pct ?? totals.statements?.coverage ?? 0,
      functions: totals.functions?.pct ?? totals.functions?.coverage ?? 0,
      branches: totals.branches?.pct ?? totals.branches?.coverage ?? 0
    };

    const failures = Object.entries(THRESHOLDS)
      .filter(([metric, threshold]) => (results[metric] ?? 0) / 100 < threshold)
      .map(([metric, threshold]) => `${metric} ${(results[metric] ?? 0).toFixed(2)}% < ${(threshold * 100).toFixed(0)}%`);

    if (failures.length > 0) {
      console.error('Coverage thresholds not met:\n- ' + failures.join('\n- '));
      process.exit(1);
    } else {
      console.log('Coverage thresholds met:', results);
    }
  } catch (error) {
    console.error('Coverage check failed:', error.message);
    process.exit(1);
  }
}

main();
