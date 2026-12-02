const fs = require('fs');
const b = fs.readFileSync(process.argv[2]);
let i = b.indexOf(Buffer.from('{"type"'));
if (i < 0) i = b.indexOf(Buffer.from('{"seq"'));
console.log('plainStart', i, 'total', b.length);
if (i >= 0) {
  fs.writeFileSync(process.argv[3], b.slice(i));
  console.log('tailBytes', b.length - i);
} else {
  console.log('no plain json found');
}