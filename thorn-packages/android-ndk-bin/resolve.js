const parse = v => {
  const m = v.match(/^r(\d+)([a-z]?)$/)
  return [Number(m[1]), m[2]]
}

const cmp = (a, b) => {
  const [an, as] = parse(a)
  const [bn, bs] = parse(b)
  return an - bn || as.localeCompare(bs)
}

export default async function resolve() {
  const response = await fetch("https://dl.google.com/android/repository/repository2-3.xml")
  if (!response.ok) throw new Error(`android-ndk-bin releases: HTTP ${response.status}`)
  const xml = await response.text()
  // Match stable r23+ releases published as android-ndk-<version>-linux.zip (excludes beta/rc).
  const versions = Array.from(new Set(
    Array.from(xml.matchAll(/<url>android-ndk-(r\d+[a-z]?)-linux\.zip<\/url>/g), m => m[1]),
  )).sort((a, b) => cmp(b, a))
  if (!versions.length) throw new Error("android-ndk-bin releases: no stable releases found")
  return { versions, aliases: { latest: versions[0] } }
}
