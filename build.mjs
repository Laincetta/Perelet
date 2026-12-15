import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const read = (file) => readFile(new URL(file, import.meta.url), 'utf8');
const icon = await readFile(new URL('./desktop/renderer/mark.png', import.meta.url), 'base64');
const [html, css, formats, matching, ui] = await Promise.all([
  read('./index.html'),
  read('./style.css'),
  read('./formats.mjs'),
  read('./matching.mjs'),
  read('./app.mjs'),
]);

function moduleScope(source, names) {
  const body = source.replace(/^export (?=(?:async )?function |const |class )/gm, '');
  return 'const { ' + names + ' } = (() => {\n' + body + '\nreturn { ' + names + ' };\n})();\n';
}

const script = '"use strict";\n'
  + moduleScope(formats, 'parseVCard, parseTelegram, writeVCard')
  + moduleScope(matching, 'matchContacts')
  + ui.replace(/^import .+;\r?\n/gm, '');

if (/<\/script/i.test(script) || /<\/style/i.test(css)) throw new Error('Unexpected closing tag in bundle source');
new Script(script);
const bundle = html
  .replace('src="desktop/renderer/mark.png"', 'src="data:image/png;base64,' + icon + '"')
  .replace('<!-- STYLE -->', () => '<style>\n' + css + '\n</style>')
  .replace('<!-- SCRIPT -->', () => '<script>\n' + script + '\n</script>');
await writeFile(new URL('./Perelet.html', import.meta.url), bundle, 'utf8');
