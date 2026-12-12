"""Migrate a live development SQLite snapshot to packaged EcoTrack, preserving both histories."""
import argparse, hashlib, json, os, shutil, sqlite3, time, uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

TABLES = ('monitor_nodes','monitor_calibrations','sensor_schedules','schedule_dispatches',
          'telemetry','telemetry_monitor_sources','telemetry_cloud_receipts',
          'monitor_samples','monitor_ac_events','monitor_recovered_measurements')

def quote(name):
    return '"' + name.replace('"','""') + '"'

def connect_readonly(path):
    db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, timeout=20)
    db.row_factory = sqlite3.Row
    return db

def tables(db):
    return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}

def columns(db, table):
    return [row[1] for row in db.execute('PRAGMA table_info('+quote(table)+')')]

def primary(db, table):
    rows = db.execute('PRAGMA table_info('+quote(table)+')').fetchall()
    return [row[1] for row in sorted(rows, key=lambda row: row[5]) if row[5]]

def counts(db):
    return {name: db.execute('SELECT count(*) FROM '+quote(name)).fetchone()[0]
            for name in sorted(tables(db)) if not name.startswith('sqlite_')}

def snapshot(source, destination):
    if Path(source).resolve() == Path(destination).resolve():
        raise ValueError('Snapshot source and destination must differ.')
    with closing(connect_readonly(source)) as src, closing(sqlite3.connect(destination)) as dst:
        src.backup(dst)
        dst.commit()
        dst.execute('PRAGMA journal_mode=DELETE')
        if dst.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ValueError('SQLite snapshot failed integrity verification.')

def observed_time(row):
    values = dict(row)
    stamp = values.get('observed_at') or values.get('created')
    if not stamp:
        for key in ('payload','reading'):
            try:
                payload = json.loads(values.get(key) or '{}')
                stamp = payload.get('observed_at') or payload.get('created')
                if stamp: break
            except (ValueError, TypeError, AttributeError):
                pass
    if not isinstance(stamp,str): return None
    try:
        parsed = datetime.fromisoformat(stamp.replace('Z','+00:00'))
        return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp()
    except ValueError:
        return None

def stage_migration(source, target, directory):
    source, target, directory = Path(source).resolve(), Path(target).resolve(), Path(directory).resolve()
    if source == target or not source.is_file():
        raise ValueError('Choose distinct source/target paths and an existing source database.')
    directory.mkdir(parents=True, exist_ok=False)
    source_copy, previous_copy = directory/'development-snapshot.db', directory/'packaged-before.db'
    staged, verified = directory/'migrated.db', directory/'verified-backup.db'
    snapshot(source, source_copy)
    if target.exists():
        snapshot(target, previous_copy)
    snapshot(source_copy, staged)
    report = {'source':str(source),'target':str(target),'source_snapshot':str(source_copy),
              'previous_packaged_backup':str(previous_copy) if previous_copy.exists() else None,
              'staged':str(staged),'verified_backup':str(verified),'merged':{},'applied':False}
    with closing(sqlite3.connect(staged)) as merged:
        merged.row_factory = sqlite3.Row
        merged.execute('PRAGMA foreign_keys=ON')
        report['source_counts'] = counts(merged)
        cutoff = None
        skipped_ids = set()
        report['skipped_previously_deleted'] = {}
        if 'telemetry_local_reset' in tables(merged):
            marker = merged.execute('SELECT deleted_through FROM telemetry_local_reset WHERE id=1').fetchone()
            if marker: cutoff = observed_time({'observed_at':marker[0]})
        if previous_copy.exists():
            with closing(connect_readonly(previous_copy)) as old:
                common = tables(merged) & tables(old)
                for table in TABLES:
                    if table not in common:
                        continue
                    names = [name for name in columns(merged,table) if name in columns(old,table)]
                    keys = primary(merged,table)
                    existing = {tuple(row) for row in merged.execute('SELECT '+','.join(map(quote,keys))+' FROM '+quote(table))}
                    inserted = 0
                    for row in old.execute('SELECT * FROM '+quote(table)):
                        identity = tuple(row[name] for name in keys)
                        if identity in existing:
                            continue  # Development values are authoritative for matching IDs.
                        values = {name:row[name] for name in names}
                        stamp = observed_time(row)
                        if table in ('telemetry','monitor_samples','monitor_ac_events','telemetry_monitor_sources','telemetry_cloud_receipts','monitor_recovered_measurements') and cutoff is not None and stamp is not None and stamp <= cutoff:
                            report['skipped_previously_deleted'][table] = report['skipped_previously_deleted'].get(table,0) + 1
                            skipped_ids.update(str(row[key]) for key in keys)
                            continue
                        if table == 'monitor_nodes' and values.get('active') and merged.execute(
                                'SELECT 1 FROM monitor_nodes WHERE aircon_id=? AND active=1',(values['aircon_id'],)).fetchone():
                            values['active'] = 0
                            if 'registry_retired' in values: values['registry_retired'] = 1
                        merged.execute('INSERT INTO '+quote(table)+' ('+','.join(map(quote,names))+') VALUES ('+','.join('?' for _ in names)+')',
                                       [values[name] for name in names])
                        existing.add(identity); inserted += 1
                    report['merged'][table] = inserted
                if 'monitor_sync_outbox' in common:
                    existing = {tuple(row) for row in merged.execute('SELECT table_name,object_id FROM monitor_sync_outbox')}
                    inserted = 0
                    for row in old.execute('SELECT table_name,object_id,payload FROM monitor_sync_outbox ORDER BY id'):
                        key = (row['table_name'],row['object_id'])
                        if key in existing or str(row['object_id']) in skipped_ids: continue
                        merged.execute('INSERT INTO monitor_sync_outbox(table_name,object_id,payload) VALUES(?,?,?)',tuple(row))
                        existing.add(key); inserted += 1
                    report['merged']['monitor_sync_outbox'] = inserted
        # Invalidate cached snapshots so the packaged UI reads the merged history.
        if 'monitor_revision' in tables(merged):
            merged.execute('UPDATE monitor_revision SET generation=?,version=version+1 WHERE id=1',(str(uuid.uuid4()),))
        if 'telemetry_history_generation' in tables(merged):
            merged.execute('UPDATE telemetry_history_generation SET token=? WHERE id=1',(str(uuid.uuid4()),))
        if 'telemetry_backup_state' in tables(merged):
            merged.execute('UPDATE telemetry_backup_state SET last_success=?,completed_epoch=?,filename=?,error=NULL WHERE id=1',
                           (datetime.now(timezone.utc).isoformat(),time.time(),str(verified)))
        merged.commit()
        errors = merged.execute('PRAGMA foreign_key_check').fetchall()
        if errors: raise ValueError('Merged database contains unresolved foreign key references.')
        if merged.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ValueError('Merged database failed integrity verification.')
        report['merged_counts'] = counts(merged)
        # Every source business row must survive with its original values.
        with closing(connect_readonly(source_copy)) as original:
            for table in TABLES:
                if table not in tables(original): continue
                names=columns(original,table); keys=primary(original,table)
                for row in original.execute('SELECT * FROM '+quote(table)):
                    actual=merged.execute('SELECT '+','.join(map(quote,names))+' FROM '+quote(table)+' WHERE '+
                                          ' AND '.join(quote(key)+' IS ?' for key in keys),[row[key] for key in keys]).fetchone()
                    if actual is None or tuple(actual) != tuple(row):
                        raise ValueError('A source business row changed during migration: '+table)
    snapshot(staged, verified)
    report['integrity'] = 'ok'
    (directory/'migration-report.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    return report

def apply_migration(report):
    target, staged = Path(report['target']), Path(report['staged'])
    target.parent.mkdir(parents=True,exist_ok=True)
    # The caller must stop the packaged app before replacement. Flush old WAL first.
    if target.exists():
        with closing(sqlite3.connect(target,timeout=5)) as db:
            status=db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
            if status and status[0]: raise ValueError('Close the packaged app before migration.')
    for suffix in ('-wal','-shm'):
        sidecar=Path(str(target)+suffix)
        if sidecar.exists():
            if sidecar.resolve().parent != target.resolve().parent:
                raise ValueError('Unexpected SQLite sidecar location.')
            sidecar.unlink()
    incoming=target.with_name(target.name+'.migration-'+uuid.uuid4().hex)
    try:
        shutil.copy2(staged,incoming)
        if hashlib.sha256(staged.read_bytes()).digest() != hashlib.sha256(incoming.read_bytes()).digest():
            raise ValueError('The staged SQLite file did not copy exactly.')
        os.replace(incoming,target)
    finally:
        if incoming.exists():
            if incoming.resolve().parent != target.resolve().parent:
                raise ValueError('Unexpected migration temporary path.')
            incoming.unlink()
    with closing(connect_readonly(target)) as db:
        if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok' or counts(db)!=report['merged_counts']:
            raise ValueError('Installed SQLite verification did not match the staged snapshot.')
    report['applied']=True
    Path(report['staged']).with_name('migration-report.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    return report

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--source',required=True);parser.add_argument('--target',required=True)
    parser.add_argument('--output',required=True);parser.add_argument('--apply',action='store_true')
    args=parser.parse_args()
    report=stage_migration(args.source,args.target,args.output)
    if args.apply:apply_migration(report)
    print(json.dumps(report))

if __name__=='__main__':
    main()

