import test from 'node:test';
import assert from 'node:assert/strict';
import { changeUser, checkUserRequest, listUsers } from '../lib/users.js';

// Answers each query with the first matching reply, and records everything else.
function fakeConnection(database, replies = []) {
  const ran = [];
  return {
    ran,
    currentDatabase: async () => database,
    begin: async () => ran.push('BEGIN'),
    commit: async () => ran.push('COMMIT'),
    rollback: async () => ran.push('ROLLBACK'),
    async query(text) {
      const reply = replies.find(([pattern]) => pattern.test(text));
      if (reply?.[1] instanceof Error) throw reply[1];
      if (reply) return reply[1];
      ran.push(text);
      return [];
    },
  };
}

const mssqlUser = (values) => [/sys\.server_principals/, [{ name: 'dara', locked: false, dbUser: 'dara', self: 0, sysadmin: 0, reader: 0, writer: 0, owner: 0, ...values }]];
const mysqlReplies = (grants = [], user = {}) => [
  [/FROM mysql\.user/, [{ User: 'dara', Host: '%', Super_priv: 'N', account_locked: 'N', ...user }]],
  [/CURRENT_USER/, [{ me: 'root@localhost' }]],
  [/SCHEMA_PRIVILEGES/, grants],
  [/partial_revokes/, []],
];

test('SQL Server: adding a user quotes everything, hides the password, and runs in a transaction', async () => {
  const connection = fakeConnection('Sales');
  const result = await changeUser(connection, 'mssql', { action: 'create', name: "a]b", password: "p'w", level: 'write' });
  assert.deepEqual(connection.ran, [
    'BEGIN',
    "CREATE LOGIN [a]]b] WITH PASSWORD = N'p''w'",
    'CREATE USER [a]]b] FOR LOGIN [a]]b]',
    'ALTER ROLE db_datareader ADD MEMBER [a]]b]',
    'ALTER ROLE db_datawriter ADD MEMBER [a]]b]',
    'COMMIT',
  ]);
  assert.equal(result.statements[0], "CREATE LOGIN [a]]b] WITH PASSWORD = N'******'");
});

test('SQL Server: a lower level takes the higher roles away', async () => {
  const connection = fakeConnection('Sales', [mssqlUser({ dbUser: 'dara_db', owner: 1 })]);
  await changeUser(connection, 'mssql', { action: 'level', name: 'dara', host: null, level: 'read' });
  assert.deepEqual(connection.ran, [
    'BEGIN',
    'ALTER ROLE db_owner DROP MEMBER [dara_db]',
    'ALTER ROLE db_datareader ADD MEMBER [dara_db]',
    'COMMIT',
  ]);
});

test('our own login cannot be locked or lose permission, and administrators are left alone', async () => {
  const self = fakeConnection('Sales', [mssqlUser({ self: 1, reader: 1 })]);
  await assert.rejects(changeUser(self, 'mssql', { action: 'lock', name: 'dara', host: null }), /logged in as this user/);
  await assert.rejects(changeUser(self, 'mssql', { action: 'level', name: 'dara', host: null, level: 'none' }), /logged in as this user/);
  assert.equal((await changeUser(self, 'mssql', { action: 'password', name: 'dara', host: null, password: 'new1' })).self, true);

  const admin = fakeConnection('Sales', [mssqlUser({ dbUser: 'dbo' })]);
  await assert.rejects(changeUser(admin, 'mssql', { action: 'level', name: 'dara', host: null, level: 'read' }), /administrator/);
  assert.deepEqual(admin.ran, []);
});

test('a failed change is rolled back and the error does not show the password', async () => {
  const connection = fakeConnection('Sales', [[/CREATE LOGIN/, new Error("bad password 'secret99'")]]);
  const error = await changeUser(connection, 'mssql', { action: 'create', name: 'x', password: 'secret99', level: 'read' }).catch((caught) => caught);
  assert.equal(error.message, "bad password '******'");
  assert.deepEqual(connection.ran, ['BEGIN', 'ROLLBACK']);
});

test('PostgreSQL: changing the level revokes first and covers future tables', async () => {
  const connection = fakeConnection('shop', [
    [/pg_roles/, [{ name: 'dara', locked: false, self: false, admin: false, owner: false, writer: true, reader: true }]],
    [/pg_namespace/, [{ name: 'public' }]],
  ]);
  await changeUser(connection, 'postgres', { action: 'level', name: 'dara', host: null, level: 'read' });
  assert.equal(connection.ran.filter((sql) => /REVOKE/.test(sql)).length, 6);
  assert.deepEqual(connection.ran.slice(7), [
    'GRANT CONNECT ON DATABASE "shop" TO "dara"',
    'GRANT USAGE ON SCHEMA "public" TO "dara"',
    'GRANT SELECT ON ALL TABLES IN SCHEMA "public" TO "dara"',
    'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" GRANT SELECT ON TABLES TO "dara"',
    'COMMIT',
  ]);
});

test('PostgreSQL: a backslash in the password is kept', async () => {
  const connection = fakeConnection('shop');
  await changeUser(connection, 'postgres', { action: 'create', name: 'x', password: "a\\'b", level: 'none' });
  assert.equal(connection.ran[1], `CREATE ROLE "x" LOGIN PASSWORD E'a\\\\''b'`);
});

test('MySQL: the permission covers only this database, even with _ in its name', async () => {
  const connection = fakeConnection('my_db', mysqlReplies([{ grantee: "'dara'@'%'", pattern: 'my_db', privilege: 'INSERT' }]));
  assert.equal((await listUsers(connection, 'mysql')).users[0].level, 'write');
  await changeUser(connection, 'mysql', { action: 'level', name: 'dara', host: '%', level: 'read' });
  assert.deepEqual(connection.ran, [
    "REVOKE ALL PRIVILEGES ON `my_db`.* FROM 'dara'@'%'",
    "GRANT SELECT ON `my\\_db`.* TO 'dara'@'%'",
  ]);
});

test('MySQL: an error says which steps already finished', async () => {
  const connection = fakeConnection('shop', [[/^GRANT/, new Error('denied')], ...mysqlReplies()]);
  await assert.rejects(
    changeUser(connection, 'mysql', { action: 'create', name: 'x', password: 'secret99', level: 'read' }),
    (error) => /denied/.test(error.message) && /CREATE USER 'x'@'%' IDENTIFIED BY '\*{6}'/.test(error.message) && !/secret99/.test(error.message),
  );
});

test('SQL Server: removing a user drops it from every database, then the login', async () => {
  const connection = fakeConnection('Sales', [
    [/FROM sys\.databases/, [{ name: 'HR' }, { name: "O'x" }, { name: 'Old' }]],
    [/\[HR\]\.sys\.database_principals/, [{ dbUser: 'dara' }]],
    [/\[O'x\]\.sys\.database_principals/, [{ dbUser: "d'a]ra" }]],
    [/\[Old\]\.sys\.database_principals/, []],
    mssqlUser({ reader: 1 }),
  ]);
  await changeUser(connection, 'mssql', { action: 'remove', name: 'dara', host: null });
  assert.deepEqual(connection.ran, [
    'BEGIN',
    "EXEC [HR].sys.sp_executesql N'DROP USER [dara]'",
    "EXEC [O'x].sys.sp_executesql N'DROP USER [d''a]]ra]'",
    'DROP LOGIN [dara]',
    'COMMIT',
  ]);
});

test('PostgreSQL: removing a user takes its permissions away first, and an error says what still needs it', async () => {
  const replies = [
    [/pg_roles/, [{ name: 'dara', locked: false, self: false, admin: false, owner: false, writer: false, reader: false }]],
    [/pg_namespace/, [{ name: 'public' }]],
  ];
  const request = { action: 'remove', name: 'dara', host: null };
  const connection = fakeConnection('shop', replies);
  await changeUser(connection, 'postgres', request);
  assert.equal(connection.ran.filter((sql) => /REVOKE/.test(sql)).length, 6);
  assert.deepEqual(connection.ran.slice(-2), ['DROP ROLE "dara"', 'COMMIT']);

  const busy = fakeConnection('shop', [[/DROP ROLE/, Object.assign(new Error('cannot be dropped'), { detail: 'owner of table t' })], ...replies]);
  await assert.rejects(changeUser(busy, 'postgres', request), /cannot be dropped\nowner of table t/);
  assert.equal(busy.ran.at(-1), 'ROLLBACK');
});

test('removing works on MySQL, but never for our own login or an administrator', async () => {
  const request = { action: 'remove', name: 'dara', host: '%' };
  const connection = fakeConnection('shop', mysqlReplies());
  await changeUser(connection, 'mysql', request);
  assert.deepEqual(connection.ran, ["DROP USER 'dara'@'%'"]);

  const admin = fakeConnection('shop', mysqlReplies([], { Super_priv: 'Y' }));
  await assert.rejects(changeUser(admin, 'mysql', request), /cannot be removed/);
  const self = fakeConnection('shop', [mssqlUser({ self: 1 })]);
  await assert.rejects(changeUser(self, 'mssql', { ...request, host: null }), /logged in as this user/);
  assert.deepEqual([...admin.ran, ...self.ran], []);
});

test('SQL Server: administrator can be given and taken away', async () => {
  const request = { action: 'level', name: 'dara', host: null };
  const up = fakeConnection('Sales', [mssqlUser({ reader: 1 })]);
  await changeUser(up, 'mssql', { ...request, level: 'admin' });
  assert.deepEqual(up.ran, ['BEGIN', 'ALTER SERVER ROLE sysadmin ADD MEMBER [dara]', 'COMMIT']);

  const down = fakeConnection('Sales', [mssqlUser({ sysadmin: 1, reader: 1 })]);
  await changeUser(down, 'mssql', { ...request, level: 'none' });
  assert.deepEqual(down.ran, ['BEGIN', 'ALTER SERVER ROLE sysadmin DROP MEMBER [dara]', 'ALTER ROLE db_datareader DROP MEMBER [dara]', 'COMMIT']);
});

test('MySQL: administrator covers the server and needs no database', async () => {
  const request = { action: 'level', name: 'dara', host: '%' };
  const up = fakeConnection(null, mysqlReplies());
  await changeUser(up, 'mysql', { ...request, level: 'admin' });
  assert.deepEqual(up.ran, ["GRANT ALL PRIVILEGES ON *.* TO 'dara'@'%' WITH GRANT OPTION"]);

  const down = fakeConnection('shop', mysqlReplies([], { Super_priv: 'Y' }));
  await changeUser(down, 'mysql', { ...request, level: 'read' });
  assert.deepEqual(down.ran, [
    "REVOKE ALL PRIVILEGES ON *.* FROM 'dara'@'%'",
    "REVOKE GRANT OPTION ON *.* FROM 'dara'@'%'",
    "GRANT SELECT ON `shop`.* TO 'dara'@'%'",
  ]);
});

test('a permission needs a database, and bad input is refused', async () => {
  await assert.rejects(changeUser(fakeConnection(null, mysqlReplies()), 'mysql', { action: 'create', name: 'x', password: 'p', level: 'read' }), /No database is selected/);
  const check = (request) => checkUserRequest('mysql', { action: 'create', name: 'x', password: 'p', level: 'read', ...request });
  assert.equal(check({}), null);
  assert.match(check({ name: '' }), /user name/);
  assert.match(check({ name: 'x'.repeat(33) }), /too long/);
  assert.match(check({ password: '' }), /password/);
  assert.equal(check({ level: 'admin' }), null);
  assert.match(check({ level: 'god' }), /permission/);
  assert.match(check({ action: 'drop' }), /Unknown/);
});
