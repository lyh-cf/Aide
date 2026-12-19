export function keywordFeatures(text: string) {
  const lower = text.toLowerCase()
  const features = new Set<string>()
  for (const word of lower.match(/[a-z0-9]+/g) ?? [])
    if (word.length >= 2) features.add(word)
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) features.add(run)
    else
      for (let index = 0; index < run.length - 1; index++)
        features.add(run.slice(index, index + 2))
  }
  return features
}
