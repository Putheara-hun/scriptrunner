// Lists, adds and removes database users, and changes their password, lock state and permission level.
// Levels apply to the current database: none, read, write (read and change data) or full.
// admin covers the whole server on SQL Server and MySQL. On PostgreSQL it means owning the database,
// because hosted servers keep superuser for themselves.

export const USER_LEVELS = ['none', 'read', 'write', 'full', 'admin'];

const HIDDEN_PASSWORD = '******';
const NAME_LIMITS = { mssql: 128, postgres: 63, mysql: 32 };
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export function supportsUsers(type) {
  return Object.hasOwn(NAME_LIMITS, type);
}

const doubled = (text, quote) => String(text).replaceAll(quote, quote + quote);

const mssql = {
  transactional: true,
  id: (name) => `[${doubled(name, ']')}]`,
  text: (value) => `N'${doubled(value, "'")}'`,

  async list(query) {
    const hasRole = (role) => `CASE WHEN EXISTS (
        SELECT 1 FROM sys.database_role_members m
        JOIN sys.database_principals r ON r.principal_id = m.role_principal_id
        WHERE m.member_principal_id = dp.principal_id AND r.name = '${role}') THEN 1 ELSE 0 END`;
    const rows = await query(
      `SELECT sp.name AS name, sp.is_disabled AS locked, dp.name AS dbUser,
              CASE WHEN sp.sid = SUSER_SID() THEN 1 ELSE 0 END AS self,
              ISNULL(IS_SRVROLEMEMBER('sysadmin', sp.name), 0) AS sysadmin,
              ${hasRole('db_datareader')} AS reader,
              ${hasRole('db_datawriter')} AS writer,
              ${hasRole('db_owner')} AS owner
       FROM sys.server_principals sp
       LEFT JOIN sys.database_principals dp ON dp.sid = sp.sid
       WHERE sp.type = 'S' AND sp.name NOT LIKE '##%'
       ORDER BY sp.name`,
    );
    return rows.map((row) => {
      const roles = [row.reader && 'db_datareader', row.writer && 'db_datawriter', row.owner && 'db_owner'].filter(Boolean);
      let level = 'none';
      if (row.sysadmin || row.dbUser === 'dbo') level = 'admin';
      else if (row.owner) level = 'full';
      else if (row.writer) level = 'write';
      else if (row.reader) level = 'read';
      return { name: row.name, host: null, level, locked: Boolean(row.locked), self: Boolean(row.self), fixed: row.dbUser === 'dbo', dbUser: row.dbUser, roles };
    });
  },

  create: ({ name }, password) => [`CREATE LOGIN ${mssql.id(name)} WITH PASSWORD = ${mssql.text(password)}`],
  password: ({ name }, password) => [`ALTER LOGIN ${mssql.id(name)} WITH PASSWORD = ${mssql.text(password)}`],
  lock: ({ name }, locked) => [`ALTER LOGIN ${mssql.id(name)} ${locked ? 'DISABLE' : 'ENABLE'}`],
  // The login works for the whole server, so its user goes from every database we can open.
  async remove({ name }, database, query) {
    const statements = [];
    const databases = await query(
      `SELECT name FROM sys.databases
       WHERE state = 0 AND is_read_only = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name`,
    );
    for (const db of databases) {
      const [found] = await query(
        `SELECT dp.name AS dbUser FROM ${mssql.id(db.name)}.sys.database_principals dp
         JOIN sys.server_principals sp ON sp.sid = dp.sid WHERE sp.name = ${mssql.text(name)}`,
      );
      if (!found || found.dbUser === 'dbo') continue;
      statements.push(`EXEC ${mssql.id(db.name)}.sys.sp_executesql ${mssql.text(`DROP USER ${mssql.id(found.dbUser)}`)}`);
    }
    return [...statements, `DROP LOGIN ${mssql.id(name)}`];
  },
  async level(user, level) {
    const login = mssql.id(user.name);
    if (level === 'admin') return [`ALTER SERVER ROLE sysadmin ADD MEMBER ${login}`];
    const wanted = { none: [], read: ['db_datareader'], write: ['db_datareader', 'db_datawriter'], full: ['db_owner'] }[level];
    const current = user.roles ?? [];
    const member = mssql.id(user.dbUser ?? user.name);
    const statements = [];
    if (user.level === 'admin') statements.push(`ALTER SERVER ROLE sysadmin DROP MEMBER ${login}`);
    if (!user.dbUser && level !== 'none') statements.push(`CREATE USER ${member} FOR LOGIN ${login}`);
    for (const role of current) if (!wanted.includes(role)) statements.push(`ALTER ROLE ${role} DROP MEMBER ${member}`);
    for (const role of wanted) if (!current.includes(role)) statements.push(`ALTER ROLE ${role} ADD MEMBER ${member}`);
    return statements;
  },
};

const postgres = {
  transactional: true,
  id: (name) => `"${doubled(name, '"')}"`,
  text: (value) => {
    const quoted = `'${doubled(doubled(value, '\\'), "'")}'`;
    return String(value).includes('\\') ? `E${quoted}` : quoted;
  },

  async list(query) {
    const rows = await query(
      `WITH acl AS (
         SELECT a.grantee, a.privilege_type, 'database' AS kind
         FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a
         WHERE d.datname = current_database()
         UNION ALL
         SELECT a.grantee, a.privilege_type, 'table'
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
         UNION ALL
         SELECT a.grantee, a.privilege_type, 'table'
         FROM pg_default_acl f CROSS JOIN LATERAL aclexplode(f.defaclacl) a
         WHERE f.defaclobjtype = 'r'
       )
       SELECT r.rolname AS name, NOT r.rolcanlogin AS locked, r.rolname = current_user AS self,
              (r.rolsuper OR pg_has_role(r.oid, d.datdba, 'USAGE')) AS admin,
              r.rolsuper AS superuser, r.oid = d.datdba AS owns,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS we_are_superuser,
              EXISTS (SELECT 1 FROM acl WHERE grantee = r.oid AND kind = 'database' AND privilege_type = 'CREATE') AS owner,
              EXISTS (SELECT 1 FROM acl WHERE grantee = r.oid AND kind = 'table' AND privilege_type = 'INSERT') AS writer,
              EXISTS (SELECT 1 FROM acl WHERE grantee = r.oid AND kind = 'table' AND privilege_type = 'SELECT') AS reader
       FROM pg_roles r CROSS JOIN pg_database d
       WHERE d.datname = current_database() AND r.rolname !~ '^pg_'
       ORDER BY r.rolname`,
    );
    return rows.map((row) => {
      let level = 'none';
      if (row.admin) level = 'admin';
      else if (row.owner) level = 'full';
      else if (row.writer) level = 'write';
      else if (row.reader) level = 'read';
      // Only a superuser can change a superuser, and a member of the owner has no level of its own to change.
      const fixed = level === 'admin' && (row.superuser ? !row.we_are_superuser : !row.owns);
      return { name: row.name, host: null, level, locked: row.locked, self: row.self, fixed, superuser: row.superuser, owns: row.owns };
    });
  },

  create: ({ name }, password) => [`CREATE ROLE ${postgres.id(name)} LOGIN PASSWORD ${postgres.text(password)}`],
  password: ({ name }, password) => [`ALTER ROLE ${postgres.id(name)} PASSWORD ${postgres.text(password)}`],
  lock: ({ name }, locked) => [`ALTER ROLE ${postgres.id(name)} ${locked ? 'NOLOGIN' : 'LOGIN'}`],
  // PostgreSQL refuses to drop a role that still has permissions, so take them away first.
  remove: async (user, database, query) => [
    ...(await postgres.level({ ...user, level: 'full' }, 'none', database, query)),
    `DROP ROLE ${postgres.id(user.name)}`,
  ],
  async level(user, level, database, query) {
    const schemas = (await query(
      `SELECT nspname AS name FROM pg_namespace
       WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' ORDER BY nspname`,
    )).map((row) => postgres.id(row.name));
    const who = postgres.id(user.name);
    const db = postgres.id(database);
    const statements = [];

    if (level === 'admin') {
      const [me] = await query('SELECT rolname AS name, rolsuper AS superuser, rolcreaterole AS roles, rolcreatedb AS databases FROM pg_roles WHERE rolname = current_user');
      if (me.superuser) return [`ALTER ROLE ${who} SUPERUSER`];
      const extras = [me.roles && 'CREATEROLE', me.databases && 'CREATEDB'].filter(Boolean).join(' ');
      return [
        // Being a member of the new owner lets our own login keep all its access.
        `GRANT ${who} TO ${postgres.id(me.name)}`,
        ...(extras ? [`ALTER ROLE ${who} ${extras}`] : []),
        ...(await postgres.level({ ...user, level: 'none' }, 'full', database, query)),
        `ALTER DATABASE ${db} OWNER TO ${who}`,
      ];
    }
    if (user.superuser) statements.push(`ALTER ROLE ${who} NOSUPERUSER`);
    if (user.owns) statements.push(`ALTER DATABASE ${db} OWNER TO CURRENT_USER`);
    if (user.level === 'admin') statements.push(`ALTER ROLE ${who} NOCREATEROLE NOCREATEDB`);

    // Start clean, so choosing a lower level really takes the higher one away.
    if (user.level !== 'none') {
      statements.push(`REVOKE ALL ON DATABASE ${db} FROM ${who}`);
      for (const schema of schemas) {
        statements.push(
          `REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${who}`,
          `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${schema} FROM ${who}`,
          `REVOKE ALL ON SCHEMA ${schema} FROM ${who}`,
          `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON TABLES FROM ${who}`,
          `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON SEQUENCES FROM ${who}`,
        );
      }
    }
    if (level === 'none') return statements;

    const rights = {
      read: { database: 'CONNECT', schema: 'USAGE', tables: 'SELECT', sequences: null },
      write: { database: 'CONNECT', schema: 'USAGE', tables: 'SELECT, INSERT, UPDATE, DELETE', sequences: 'USAGE, SELECT' },
      full: { database: 'ALL', schema: 'ALL', tables: 'ALL', sequences: 'ALL' },
    }[level];
    statements.push(`GRANT ${rights.database} ON DATABASE ${db} TO ${who}`);
    for (const schema of schemas) {
      statements.push(
        `GRANT ${rights.schema} ON SCHEMA ${schema} TO ${who}`,
        `GRANT ${rights.tables} ON ALL TABLES IN SCHEMA ${schema} TO ${who}`,
        `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT ${rights.tables} ON TABLES TO ${who}`,
      );
      if (rights.sequences) {
        statements.push(
          `GRANT ${rights.sequences} ON ALL SEQUENCES IN SCHEMA ${schema} TO ${who}`,
          `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT ${rights.sequences} ON SEQUENCES TO ${who}`,
        );
      }
    }
    return statements;
  },
};

const mysql = {
  // MySQL saves each of these statements at once and cannot roll them back.
  transactional: false,
  id: (name) => `\`${doubled(name, '`')}\``,
  text: (value) => `'${doubled(doubled(value, '\\'), "'")}'`,
  account: ({ name, host }) => `${mysql.text(name)}@${mysql.text(host)}`,

  async list(query, database) {
    const accounts = await query('SELECT * FROM mysql.user ORDER BY User, Host');
    const [{ me }] = await query('SELECT CURRENT_USER() AS me');

    // MariaDB keeps the lock state somewhere else.
    const lockedAccounts = new Set();
    if (accounts.length && !('account_locked' in accounts[0])) {
      try {
        const rows = await query(`SELECT User AS name, Host AS host FROM mysql.global_priv WHERE JSON_VALUE(Priv, '$.account_locked') = 1`);
        for (const row of rows) lockedAccounts.add(`${row.name}@${row.host}`);
      } catch {

      }
    }

    const grants = new Map();
    if (database) {
      const names = [database, escapeWildcards(database)].map(mysql.text).join(', ');
      const rows = await query(
        `SELECT GRANTEE AS grantee, TABLE_SCHEMA AS pattern, PRIVILEGE_TYPE AS privilege
         FROM information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA IN (${names})`,
      );
      for (const row of rows) {
        const grant = grants.get(row.grantee) ?? { patterns: new Set(), privileges: new Set() };
        grant.patterns.add(row.pattern);
        grant.privileges.add(row.privilege);
        grants.set(row.grantee, grant);
      }
    }

    return accounts
      .filter((row) => row.User && row.is_role !== 'Y' && !/^(?:mysql\.|mariadb\.sys$)/.test(row.User))
      .map((row) => {
        const key = `${row.User}@${row.Host}`;
        const grant = grants.get(`'${row.User}'@'${row.Host}'`);
        let level = 'none';
        if (row.Super_priv === 'Y') level = 'admin';
        else if (grant?.privileges.has('DROP')) level = 'full';
        else if (grant?.privileges.has('INSERT')) level = 'write';
        else if (grant?.privileges.has('SELECT')) level = 'read';
        return {
          name: row.User,
          host: row.Host,
          level,
          locked: row.account_locked === 'Y' || lockedAccounts.has(key),
          self: key === me,
          fixed: false,
          patterns: [...(grant?.patterns ?? [])],
        };
      });
  },

  create: (user, password) => [`CREATE USER ${mysql.account(user)} IDENTIFIED BY ${mysql.text(password)}`],
  password: (user, password) => [`ALTER USER ${mysql.account(user)} IDENTIFIED BY ${mysql.text(password)}`],
  lock: (user, locked) => [`ALTER USER ${mysql.account(user)} ACCOUNT ${locked ? 'LOCK' : 'UNLOCK'}`],
  remove: async (user) => [`DROP USER ${mysql.account(user)}`],
  async level(user, level, database, query) {
    const who = mysql.account(user);
    if (level === 'admin') return [`GRANT ALL PRIVILEGES ON *.* TO ${who} WITH GRANT OPTION`];
    const statements = (user.patterns ?? []).map((pattern) => `REVOKE ALL PRIVILEGES ON ${mysql.id(pattern)}.* FROM ${who}`);
    if (user.level === 'admin') {
      statements.unshift(`REVOKE ALL PRIVILEGES ON *.* FROM ${who}`, `REVOKE GRANT OPTION ON *.* FROM ${who}`);
    }
    if (level === 'none') return statements;

    // _ and % match other database names in a GRANT, except when partial_revokes is on.
    const [setting] = await query(`SHOW VARIABLES LIKE 'partial_revokes'`);
    const pattern = setting?.Value === 'ON' ? database : escapeWildcards(database);
    const rights = { read: 'SELECT', write: 'SELECT, INSERT, UPDATE, DELETE', full: 'ALL PRIVILEGES' }[level];
    statements.push(`GRANT ${rights} ON ${mysql.id(pattern)}.* TO ${who}`);
    return statements;
  },
};

function escapeWildcards(database) {
  return String(database).replace(/[\\_%]/g, '\\$&');
}

const DIALECTS = { mssql, postgres, mysql };

export async function listUsers(connection, type) {
  const database = await connection.currentDatabase();
  const users = await DIALECTS[type].list(connection.query, database);
  return {
    database,
    users: users.map(({ name, host, level, locked, self, fixed }) => ({ name, host, level, locked, self, fixed })),
  };
}

// Returns a message when the request is not usable, or null.
export function checkUserRequest(type, { action, name, password, level }) {
  if (!['create', 'password', 'level', 'lock', 'unlock', 'remove'].includes(action)) return 'Unknown action.';
  if (!name) return 'Enter a user name.';
  if (CONTROL_CHARACTERS.test(name)) return 'The user name contains characters that are not allowed.';
  const length = type === 'postgres' ? Buffer.byteLength(name) : name.length;
  if (length > NAME_LIMITS[type]) return `The user name is too long. The limit is ${NAME_LIMITS[type]} characters.`;
  if (action === 'create' || action === 'password') {
    if (!password) return 'Enter a password.';
    if (CONTROL_CHARACTERS.test(password)) return 'The password contains characters that are not allowed.';
  }
  if ((action === 'create' || action === 'level') && !USER_LEVELS.includes(level)) return 'Choose a permission.';
  return null;
}

// Runs one change. Returns the SQL that ran, with the password hidden, and whether it was our own login.
export async function changeUser(connection, type, request) {
  const dialect = DIALECTS[type];
  const { action, password, level } = request;
  const database = await connection.currentDatabase();
  const { query } = connection;

  let user;
  if (action === 'create') {
    user = { name: request.name, host: type === 'mysql' ? '%' : null, level: 'none' };
  } else {
    user = (await dialect.list(query, database))
      .find((item) => item.name === request.name && (item.host ?? null) === (request.host ?? null));
    if (!user) throw new Error(`The user "${request.name}" was not found.`);
    if (user.self && ['lock', 'level', 'remove'].includes(action)) {
      throw new Error('You are logged in as this user. Log in as a different user to change its permission, lock it or remove it.');
    }
    if (action === 'level' && user.level === level) throw new Error('This user already has that permission.');
    if (action === 'remove' && user.level === 'admin') {
      throw new Error('This user is an administrator or the owner of this database, so it cannot be removed. Give it a lower permission first.');
    }
    if (action === 'level' && user.fixed) {
      throw new Error('This administrator is managed by the server or owns this database, so its permission cannot be changed here.');
    }
  }

  const changesLevel = action === 'level' || (action === 'create' && level !== 'none');
  const needsDatabase = changesLevel && !(type === 'mysql' && level === 'admin');
  if (needsDatabase && !database) throw new Error('No database is selected. Click Databases and choose one first.');

  const steps = [];
  const add = (statements) => steps.push(...statements.map((sql) => ({ sql, shown: sql })));
  if (action === 'create' || action === 'password') {
    const shown = dialect[action](user, HIDDEN_PASSWORD);
    dialect[action](user, password).forEach((sql, i) => steps.push({ sql, shown: shown[i] }));
  }
  if (action === 'lock' || action === 'unlock') add(dialect.lock(user, action === 'lock'));
  if (action === 'remove') add(await dialect.remove(user, database, query));
  if (changesLevel) add(await dialect.level(user, level, database, query));

  const done = [];
  try {
    if (dialect.transactional) await connection.begin();
    for (const step of steps) {
      await query(step.sql);
      done.push(step.shown);
    }
    if (dialect.transactional) await connection.commit();
  } catch (error) {
    if (dialect.transactional) await connection.rollback().catch(() => {});
    let message = [error.message || 'The change failed.', error.detail].filter(Boolean).join('\n');
    if (password?.length > 3) message = message.replaceAll(password, HIDDEN_PASSWORD);
    if (!dialect.transactional && done.length) message += `\n\nThese steps finished before the error:\n${done.join(';\n')};`;
    throw new Error(message);
  }
  return { statements: done, self: Boolean(user.self) };
}
