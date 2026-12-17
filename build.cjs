const fs = require('node:fs');
const read = name => fs.readFileSync('src/' + name, 'utf8');
let source = read('plugin.js').replace('/* DEVICE_STATE */', () => read('device.js'));
fs.writeFileSync('main.js', source);
