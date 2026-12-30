// Run after npm run build. Writes the shared, synthetic contract fixture.
const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { compositionFixtures } = require('../dist/test/Artwork/compositionFixtureFactory.js');
compositionFixtures()
  .then(data =>
    writeFile(
      path.join(__dirname, '../fixtures/artwork/composition-v1.json'),
      JSON.stringify(data, null, 2) + '\n',
    ),
  )
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
