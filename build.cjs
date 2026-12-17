const fs = require('node:fs');
const read = name => fs.readFileSync('src/' + name, 'utf8');
let source = read('plugin.js');
fs.writeFileSync('main.js', source);
