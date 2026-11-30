const { spawn } = require('child_process');
const path = require('path');

const electronBinary = require('electron');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [__dirname, ...process.argv.slice(2)], {
  detached: true,
  stdio: 'ignore',
  env,
  windowsHide: false
});
child.unref();
console.log('Launched DayLight Torrent Desktop UI.');
