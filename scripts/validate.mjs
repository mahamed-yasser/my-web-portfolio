// Lightweight content checks: no dependencies, runs in CI before the build.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = path => readFile(resolve(root, path), 'utf8')

const [enRaw, arRaw, indexHtml, profileTs] = await Promise.all([
  read('src/i18n/locales/en.json'),
  read('src/i18n/locales/ar.json'),
  read('index.html'),
  read('src/data/profile.ts')
])

const errors = []
const en = JSON.parse(enRaw)
const ar = JSON.parse(arRaw)

// 1. English and Arabic must expose exactly the same keys, with no empty text.
for (const key of Object.keys(en)) {
  if (!(key in ar)) errors.push(`ar.json is missing key "${key}"`)
}
for (const key of Object.keys(ar)) {
  if (!(key in en)) errors.push(`en.json is missing key "${key}"`)
}
for (const [locale, messages] of [['en', en], ['ar', ar]]) {
  for (const [key, value] of Object.entries(messages)) {
    if (typeof value !== 'string' || value.trim() === '') {
      errors.push(`${locale}.json key "${key}" is empty or not a string`)
    }
  }
}

// 2. No unfinished-translation markers or inflated claims in public content.
const scanned = {
  'index.html': indexHtml,
  'src/data/profile.ts': profileTs,
  'src/i18n/locales/en.json': enRaw,
  'src/i18n/locales/ar.json': arRaw
}
const forbidden = [
  [/TODO_REVIEW/, 'TODO_REVIEW marker'],
  [/full[- ]stack/i, 'Full-Stack title claim'],
  [/machine learning/i, 'Machine Learning claim'],
  [/\bML\b/, 'ML claim'],
  [/OpenCV/i, 'OpenCV claim'],
  [/PyQt/i, 'PyQt claim']
]
for (const [path, content] of Object.entries(scanned)) {
  for (const [pattern, label] of forbidden) {
    if (pattern.test(content)) errors.push(`${path} contains a forbidden ${label}`)
  }
}

// 3. The four flagship repositories must be linked from both the page and data.
const flagships = ['platform', 'srt-toolkit', 'clipcutter', 'stockflow']
for (const repo of flagships) {
  const url = `https://github.com/mahamed-yasser/${repo}`
  if (!indexHtml.includes(url)) errors.push(`index.html does not link flagship repo ${repo}`)
  if (!profileTs.includes(url)) errors.push(`src/data/profile.ts does not link flagship repo ${repo}`)
}

if (errors.length > 0) {
  console.error(`Validation failed with ${errors.length} problem(s):`)
  for (const error of errors) console.error(`- ${error}`)
  process.exit(1)
}

console.log(`Validation passed: ${Object.keys(en).length} i18n keys in en/ar, 4 flagship links present, no forbidden claims.`)
