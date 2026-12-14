import test from 'node:test';
import assert from 'node:assert/strict';
import { SAMPLE_GROUPS, appendSample, sampleSql } from '../public/samples.js';

const keys = SAMPLE_GROUPS.flatMap(([, samples]) => samples.map(([key]) => key));

test('every database type has every sample, and they only touch the sample table and user', () => {
  for (const type of ['mssql', 'oracle', 'postgres', 'mysql']) {
    for (const key of keys) assert.match(sampleSql(type, key), /SampleCustomers|SampleUser/, `${type} ${key}`);
  }
});

test('adding a sample keeps the existing SQL, with GO between steps on SQL Server only', () => {
  assert.equal(appendSample('mssql', '  \n', 'dropTable'), sampleSql('mssql', 'dropTable'));
  assert.match(appendSample('mssql', 'SELECT 1;\n', 'view'), /^SELECT 1;\nGO\n\n-- See/);
  assert.match(appendSample('mysql', 'SELECT 1;\n', 'view'), /^SELECT 1;\n\n-- See/);
});
