const repo = "P-H-C/phc-winner-argon2"

export default async function resolve() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "thorn-packages",
    ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
  }
  const versions = []
  for (let page = 1; page <= 10; page++) {
    const response = await fetch(`https://api.github.com/repos/${repo}/tags?per_page=100&page=${page}`, { headers })
    if (!response.ok) throw new Error(`${repo} tags: HTTP ${response.status}`)
    const tags = await response.json()
    for (const tag of tags) {
      if (/^\d{8}$/.test(tag.name)) versions.push(tag.name)
    }
    if (tags.length < 100) break
  }
  const sorted = [...new Set(versions)].sort((a, b) => b.localeCompare(a))
  if (!sorted.length) throw new Error(`${repo} tags: no release tags found`)
  return { versions: sorted, aliases: { latest: sorted[0] } }
}
