const { app } = require('electron');
const path = require('node:path');

app.setName('Intovo');
process.title = 'Intovo';
if (process.platform === 'darwin') app.dock?.hide();
if (process.platform === 'win32') app.setAppUserModelId('Intovo.Desktop.Test');
// Keep the test's usual argv contract for suites which re-launch themselves.
process.argv.splice(1, 1);
if (process.platform === 'darwin' || process.platform === 'win32') {
  if (app.getName() !== 'Intovo' || path.parse(process.execPath).name !== 'Intovo') {
    throw new Error('请从 Intovo 测试启动器运行。');
  }
}
require(path.resolve(process.argv[1]));
