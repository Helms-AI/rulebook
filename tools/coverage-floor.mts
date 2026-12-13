export interface CoverageCounts {
  covered: number;
  total: number;
}

export function exceedsCoverageFloor({covered, total}: CoverageCounts): boolean {
  return Number.isSafeInteger(total) && total > 0 &&
    Number.isSafeInteger(covered) && covered <= total &&
    BigInt(covered) * 100n > BigInt(total) * 95n;
}
