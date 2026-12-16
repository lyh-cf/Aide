import { coverage } from './coverage.js'
import { samples } from './samples.js'
console.log(
  JSON.stringify(
    {
      github: coverage('github', samples.github),
      stripe: coverage('jobs', samples.stripe),
      tencent: coverage('jobs', samples.tencent),
      rss: coverage('rss', samples.rss),
    },
    null,
    2,
  ),
)
