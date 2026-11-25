import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reporter } from './lib/reporter';
import { generateCrossLocaleFile } from './utils/generate-cross-locale';
import { mergeAllLocales } from './utils/generate-translation-json';
import { generateKeysFile } from './utils/generate-translation-keys';

reporter.phase(
  'Merge locales',
  () => mergeAllLocales(),
  (result) => `${result.files} files, ${result.languages} languages`,
);

/*
 * Usage
 * Assuming your JSON is in "../locales/en/translation.json"
 * and you want to output to "./src/locales/keys.ts"
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

reporter.phase(
  'Cross-locale table',
  () => generateCrossLocaleFile(`${__dirname}/../src/locales`),
  (result) => `${result.languages} languages, ${result.legacyIds} legacy icon ids`,
);

reporter.phase(
  'Generate translation keys',
  () => generateKeysFile(
    `${__dirname}/../src/*`,
    `${__dirname}/../src/locales/keys.ts`,
  ),
);
