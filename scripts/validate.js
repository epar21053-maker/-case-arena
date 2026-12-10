const fs = require('node:fs');

const html = fs.readFileSync('index.html', 'utf8');
const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)]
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

JSON.parse(fs.readFileSync('catalog.json', 'utf8'));

if (!html.includes('showRewardedVideo')) throw new Error('Yandex rewarded video integration is missing');
if (html.includes('id="adm"')) throw new Error('Legacy simulated ad modal must not be shipped');

console.log('Validated ' + scripts.length + ' inline script(s), catalog.json, and Yandex ad integration.');
