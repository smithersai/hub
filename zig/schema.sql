CREATE TABLE IF NOT EXISTS projects(
    id TEXT PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL, visibility TEXT NOT NULL,
    default_branch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, request_id TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS members(
    project TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(project,actor));
-- Keep one verified object per account and one explicit grant per project. Usage
-- is a SUM over this table, so no separate counter can lag inserts or deletes.
CREATE TABLE IF NOT EXISTS objects(
    account TEXT NOT NULL, oid TEXT NOT NULL, kind TEXT NOT NULL, sha TEXT NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(account,oid));
CREATE TABLE IF NOT EXISTS grants(
    project TEXT NOT NULL REFERENCES projects(id), account TEXT NOT NULL, oid TEXT NOT NULL, at INTEGER NOT NULL,
    FOREIGN KEY(account,oid) REFERENCES objects(account,oid), PRIMARY KEY(project,oid));
CREATE INDEX IF NOT EXISTS grants_by_object ON grants(account,oid);
CREATE TABLE IF NOT EXISTS commits(
    project TEXT NOT NULL, oid TEXT NOT NULL, tree TEXT NOT NULL, shallow INTEGER NOT NULL,
    FOREIGN KEY(project,oid) REFERENCES grants(project,oid), PRIMARY KEY(project,oid));
CREATE TABLE IF NOT EXISTS parents(
    project TEXT NOT NULL, oid TEXT NOT NULL, parent TEXT NOT NULL,
    FOREIGN KEY(project,oid) REFERENCES commits(project,oid) ON DELETE CASCADE,
    PRIMARY KEY(project,oid,parent));
CREATE TABLE IF NOT EXISTS branches(
    project TEXT NOT NULL, name TEXT NOT NULL, encoded TEXT NOT NULL, head TEXT NOT NULL,
    owner TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, revision INTEGER NOT NULL,
    base TEXT, fork TEXT, request_id TEXT, restored TEXT,
    FOREIGN KEY(project,head) REFERENCES commits(project,oid), PRIMARY KEY(project,name));
CREATE INDEX IF NOT EXISTS branches_by_name ON branches(project,encoded);
CREATE TABLE IF NOT EXISTS trash(
    id TEXT PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL, head TEXT NOT NULL,
    owner TEXT NOT NULL, reason TEXT NOT NULL, deleted INTEGER NOT NULL, expires INTEGER NOT NULL,
    FOREIGN KEY(project,head) REFERENCES commits(project,oid));
CREATE INDEX IF NOT EXISTS trash_by_project ON trash(project,id);
CREATE TABLE IF NOT EXISTS parts(
    project TEXT NOT NULL REFERENCES projects(id), sha TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(project,sha));
CREATE TABLE IF NOT EXISTS deletions(
    project TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, encoded TEXT NOT NULL,
    revision INTEGER NOT NULL, PRIMARY KEY(project,name));
CREATE TABLE IF NOT EXISTS saved_branches(
    id TEXT PRIMARY KEY REFERENCES trash(id) ON DELETE CASCADE, created INTEGER NOT NULL, base TEXT, fork TEXT, request_id TEXT);
