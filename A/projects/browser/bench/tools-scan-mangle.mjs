import fs from 'node:fs'

const files = process.argv.slice(2)
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  let i = -1
  const hits = []
  while ((i = text.indexOf('\uFFFD', i + 1)) !== -1) hits.push(i)
  console.log(`${file}: ${hits.length} hit(s)`)
  for (const at of hits.slice(0, 40)) {
    const line = text.slice(0, at).split('\n').length
    console.log(`  L${line}: ...${JSON.stringify(text.slice(Math.max(0, at - 24), at + 8))}`)
  }
}
