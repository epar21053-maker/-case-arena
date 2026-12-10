const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const html = fs.readFileSync('index.html', 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  .map(match => match[1])
  .filter(source => source.trim());

if (!scripts.length) throw new Error('No inline JavaScript found');
scripts.forEach((source, index) => {
  try {
    new Function(source);
  } catch (error) {
    throw new Error('Inline script #' + (index + 1) + ': ' + error.message);
  }
});

const backend = fs.readFileSync('yandex/backend/index.js', 'utf8');
new Function(backend);
JSON.parse(fs.readFileSync('catalog.json', 'utf8'));
JSON.parse(fs.readFileSync('yandex/backend/catalog.json', 'utf8'));
JSON.parse(fs.readFileSync('yandex/backend/package.json', 'utf8'));
const deploySyntax = spawnSync('bash', ['-n', 'yandex/deploy.sh'], { encoding: 'utf8' });
if (deploySyntax.status !== 0) throw new Error('Deployment script syntax: ' + deploySyntax.stderr);

if (!html.includes('CASE_ARENA_API_URL')) throw new Error('Yandex API endpoint config is not wired');
if (!backend.includes('YDB_CONNECTION_STRING')) throw new Error('YDB connection is not configured in backend');
if (!html.includes('showRewardedVideo')) throw new Error('Yandex rewarded video integration is missing');
if (html.includes('id="adm"')) throw new Error('Legacy simulated ad modal must not be shipped');

console.log('Validated ' + scripts.length + ' inline script(s), REST backend syntax, deployment script syntax, package/catalog JSON and Yandex SDK integration.');
