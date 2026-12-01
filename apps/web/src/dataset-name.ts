export function displayDatasetName(name: string) {
  if (!name.startsWith('京东 · ')) return name;
  return name.slice('京东 · '.length) || name;
}

export type DatasetSelection = { id: string; name: string; count: number };
