export function analysisAddress(runId: string) {
  return '#analysis?' + new URLSearchParams({ run: runId });
}
