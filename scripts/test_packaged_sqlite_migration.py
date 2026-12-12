import importlib.util,json,sqlite3,tempfile
from pathlib import Path
from contextlib import closing
spec=importlib.util.spec_from_file_location('migration',Path(__file__).with_name('migrate_packaged_sqlite.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=Path(tempfile.mkdtemp(prefix='ecotrack-sqlite-migration-test-'))
def create(path,node,value):
 db=sqlite3.connect(path)
 db.executescript("CREATE TABLE monitor_nodes(id TEXT PRIMARY KEY,aircon_id TEXT,active INTEGER,registry_retired INTEGER);CREATE TABLE monitor_calibrations(id TEXT PRIMARY KEY,node_id TEXT REFERENCES monitor_nodes(id));CREATE TABLE monitor_samples(id TEXT PRIMARY KEY,node_id TEXT REFERENCES monitor_nodes(id),calibration_id TEXT REFERENCES monitor_calibrations(id),observed_at TEXT);CREATE TABLE telemetry(id TEXT PRIMARY KEY,node_id TEXT,temperature REAL);CREATE TABLE monitor_ac_events(id TEXT PRIMARY KEY,node_id TEXT,observed_at TEXT);CREATE TABLE monitor_sync_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,table_name TEXT,object_id TEXT,payload TEXT);CREATE TABLE monitor_revision(id INTEGER PRIMARY KEY,generation TEXT,version INTEGER);")
 db.execute('INSERT INTO monitor_nodes VALUES(?,?,0,1)',(node,node+'-ac'))
 db.execute('INSERT INTO monitor_calibrations VALUES(?,?)',(node+'-cal',node))
 db.execute('INSERT INTO monitor_samples VALUES(?,?,?,?)',(node+'-sample',node,node+'-cal','2026-11-11T01:00:00Z'))
 db.execute('INSERT INTO telemetry VALUES(?,?,?)',('shared',node,value))
 db.execute('INSERT INTO telemetry VALUES(?,?,?)',(node+'-row',node,value))
 db.execute('INSERT INTO monitor_ac_events VALUES(?,?,?)',(node+'-event',node,'2026-11-11T01:00:00Z'))
 db.execute('INSERT INTO monitor_sync_outbox VALUES(1,?,?,?)',('samples',node+'-sample','{}'))
 db.execute("INSERT INTO monitor_revision VALUES(1,'original',7)")
 db.commit();db.close()
source,target=root/'source.db',root/'target.db'
create(source,'source',21);create(target,'packaged',99)
report=m.stage_migration(source,target,root/'first')
assert report['merged']['telemetry']==1
assert report['merged']['monitor_samples']==1
assert report['merged']['monitor_ac_events']==1
assert report['merged']['monitor_nodes']==1
assert report['merged']['monitor_sync_outbox']==1
assert report['applied'] is False
with closing(sqlite3.connect(target)) as db:assert db.execute("SELECT temperature FROM telemetry WHERE id='shared'").fetchone()[0]==99
m.apply_migration(report)
with closing(sqlite3.connect(target)) as db:
 assert db.execute("SELECT temperature FROM telemetry WHERE id='shared'").fetchone()[0]==21
 assert db.execute('SELECT count(*) FROM monitor_samples').fetchone()[0]==2
 assert db.execute('SELECT count(*) FROM monitor_sync_outbox').fetchone()[0]==2
 assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
 assert db.execute('PRAGMA foreign_key_check').fetchall()==[]
assert Path(report['previous_packaged_backup']).exists()
again=m.stage_migration(source,target,root/'again')
assert again['merged_counts']==report['merged_counts']
try:m.stage_migration(source,source,root/'invalid')
except ValueError:pass
else:raise AssertionError('Same-path migration was allowed')
with closing(sqlite3.connect(source)) as db:
 db.execute('CREATE TABLE telemetry_local_reset(id INTEGER PRIMARY KEY,deleted_through TEXT)')
 db.execute("INSERT INTO telemetry_local_reset VALUES(1,'2026-11-01T00:00:00Z')")
 db.commit()
with closing(sqlite3.connect(target)) as db:
 db.execute('ALTER TABLE telemetry ADD COLUMN observed_at TEXT')
 db.execute("INSERT INTO telemetry(id,node_id,temperature,observed_at) VALUES('previously-deleted','packaged',20,'2026-10-01T00:00:00Z')")
 db.commit()
deleted=m.stage_migration(source,target,root/'respects-deletions')
assert deleted['skipped_previously_deleted']['telemetry']==1
with closing(sqlite3.connect(deleted['staged'])) as db:
 assert db.execute("SELECT count(*) FROM telemetry WHERE id='previously-deleted'").fetchone()[0]==0
print('PASS SQLite migration: consistent backups, preserved source rows, merged unique packaged history, preserved foreign keys, safe replacement, and idempotency.')

