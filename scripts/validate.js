const fs = require('node:fs');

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
const wsBackend = fs.readFileSync('yandex/backend/ws.js', 'utf8');
new Function(wsBackend);
JSON.parse(fs.readFileSync('catalog.json', 'utf8'));
JSON.parse(fs.readFileSync('yandex/backend/catalog.json', 'utf8'));
JSON.parse(fs.readFileSync('yandex/backend/package.json', 'utf8'));

if (!html.includes('CASE_ARENA_API_URL')) throw new Error('Yandex API endpoint config is not wired');
if (!html.includes('CASE_ARENA_WS_URL')) throw new Error('Yandex WebSocket endpoint config is not wired');
if (!wsBackend.includes('x-yc-apigateway-websocket')) throw new Error('WebSocket backend integration is missing');
if (!backend.includes('YDB_CONNECTION_STRING')) throw new Error('YDB connection is not configured in backend');
if (!html.includes('showRewardedVideo')) throw new Error('Yandex rewarded video integration is missing');
if (html.includes('id="adm"')) throw new Error('Legacy simulated ad modal must not be shipped');

console.log('Validated ' + scripts.length + ' inline script(s), REST and WebSocket backend syntax, package/catalog JSON and Yandex SDK integration.');
