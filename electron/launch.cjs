const { spawn } = require('child_process');
const path = require('path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronCli = path.join(__dirname, '..', 'node_modules', 'electron', 'cli.js');
const args = [electronCli, path.resolve(__dirname, '..'), ...process.argv.slice(2)];

const child = spawn(process.execPath, args, {
  env,
  stdio: 'inherit',
  windowsHide: false
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
