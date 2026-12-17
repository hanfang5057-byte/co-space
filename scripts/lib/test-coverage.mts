interface BranchCounts {
  covered: number;
  total: number;
}

export const branchFloors = {
  'review-core': 81.7,
  'storage-indexeddb': 80.8,
  'storage-sqlite': 73.8,
  'transport-http': 62.7,
  'transport-mcp': 74.2,
};

export function checkCoverage(
  sources: readonly string[],
  results: ReadonlyMap<string, BranchCounts>,
  floors: Readonly<Record<string, number>>,
) {
  const failures: string[] = [];
  const report: string[] = [];
  for (const [module, floor] of Object.entries(floors)) {
    let covered = 0;
    let total = 0;
    for (const file of sources.filter((source) => source.startsWith(`packages/${module}/`))) {
      const result = results.get(file);
      if (!result) failures.push(`No coverage recorded for ${file}`);
      else {
        covered += result.covered;
        total += result.total;
      }
    }
    if (total === 0) {
      failures.push(`${module}: no measured branches`);
      continue;
    }
    const percent = (100 * covered) / total;
    report.push(
      `${module}: ${percent.toFixed(2)}% branch coverage (${covered}/${total}, floor ${floor.toFixed(2)}%)`,
    );
    if (percent < floor) {
      failures.push(
        `${module}: branch coverage ${percent.toFixed(2)}% is below ${floor.toFixed(2)}%`,
      );
    }
  }
  return { report, failures };
}
