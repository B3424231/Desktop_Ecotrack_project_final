"""
EcoTrack Python Backend - Machine Learning Microservice
Telemetry and hardware services with one Extra Trees energy forecast model.
Energy outputs are labeled research-based estimates, not measured telemetry.
"""
from contextlib import closing
from flask import Flask, jsonify, request
from flask_cors import CORS
from flask_restful import Api, Resource
from datetime import datetime, timezone
from concurrent.futures import ThreadPoolExecutor
from ipaddress import ip_address
from dotenv import load_dotenv
import requests
import os
import sys
import uuid
import sqlite3
import json
import warnings
import subprocess
import re
import threading
import atexit
import numpy as np

warnings.filterwarnings('ignore')

app = Flask(__name__)
CORS(app)
api = Api(app)

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)
from backend.telemetry_schema import remove_legacy_pressure

# ===== NATIVE SQLITE3 SENSOR LOGS DATABASE =====
load_dotenv(os.path.join(os.path.dirname(__file__), '..', '.env'))
load_dotenv(os.path.join(os.path.dirname(__file__), '.env'))
SQLITE_DB_PATH = os.environ.get('ECOTRACK_SQLITE_DB_PATH') or os.path.join(os.path.dirname(__file__), 'telemetry.db')
_schedule_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix='ecotrack-schedule')

def get_db_connection():
    """Create a thread-safe connection to the SQLite3 database."""
    conn = sqlite3.connect(SQLITE_DB_PATH, timeout=20.0)
    conn.row_factory = sqlite3.Row
    return conn

def init_sqlite_db():
    """Initialize the SQLite3 database schema for high-frequency sensor logs."""
    conn = get_db_connection()
    try:
        backup = remove_legacy_pressure(conn, backup_dir=os.getenv('ECOTRACK_SQLITE_SCHEMA_BACKUP_DIR'))
        if backup:
            print(f'[*] Removed legacy telemetry pressure column; backup: {backup}')
        with conn:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS telemetry (
                    id TEXT PRIMARY KEY,
                    node_id TEXT,
                    sensor_name TEXT,
                    room_name TEXT,
                    floor_name TEXT,
                    building_name TEXT,
                    aircon_type TEXT,
                    temperature REAL,
                    battery REAL,
                    rssi REAL,
                    status TEXT,
                    created TEXT,
                    updated TEXT
                );
            """)
            conn.execute("CREATE INDEX IF NOT EXISTS idx_telem_created ON telemetry (created DESC);")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_telem_sensor ON telemetry (sensor_name);")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_telem_node ON telemetry (node_id);")
            existing_columns = {row['name'] for row in conn.execute('PRAGMA table_info(telemetry)')}
            for column, column_type in [('event_type', 'TEXT'), ('interval_seconds', 'INTEGER'), ('wake_time', 'TEXT'), ('sleep_time', 'TEXT'), ('ac_on', 'INTEGER'), ('aircon_id', 'TEXT'), ('control_snapshot', 'TEXT'), ('ac_state', 'TEXT'), ('rotation_rpm', 'REAL'), ('rotation_quality', 'TEXT'), ('observed_at', 'TEXT'), ('boot_id', 'TEXT'), ('sequence', 'INTEGER')]:
                if column not in existing_columns:
                    conn.execute(f'ALTER TABLE telemetry ADD COLUMN {column} {column_type}')
            conn.execute('''CREATE TABLE IF NOT EXISTS schedule_dispatches (
                id TEXT PRIMARY KEY, node_id TEXT, ip TEXT, interval_seconds INTEGER,
                status TEXT, error TEXT, created TEXT, updated TEXT
            )''')
            conn.execute('''CREATE TABLE IF NOT EXISTS cloud_sync_state (
                source TEXT PRIMARY KEY, cursor_created TEXT NOT NULL, cursor_id TEXT NOT NULL
            )''')
            conn.execute('''CREATE TABLE IF NOT EXISTS telemetry_cloud_receipts (
                id TEXT PRIMARY KEY, payload TEXT NOT NULL, cleaned_at TEXT
            )''')
            conn.execute('CREATE INDEX IF NOT EXISTS telemetry_cloud_pending ON telemetry_cloud_receipts(id) WHERE cleaned_at IS NULL')
            conn.execute('''CREATE TABLE IF NOT EXISTS telemetry_monitor_sources (
                source_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, payload TEXT NOT NULL
            )''')
            conn.execute('''CREATE TABLE IF NOT EXISTS telemetry_local_reset (
                id INTEGER PRIMARY KEY CHECK (id = 1), deleted_through TEXT NOT NULL
            )''')
            # Inserts append rowids. Any edit/deletion invalidates incremental
            # snapshots, including backfilled imports and rowid reuse after clears.
            conn.execute('''CREATE TABLE IF NOT EXISTS telemetry_history_generation (
                id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL
            )''')
            conn.execute('INSERT OR IGNORE INTO telemetry_history_generation VALUES (1, ?)', (uuid.uuid4().hex,))
            for operation in ('UPDATE', 'DELETE'):
                conn.execute(f'''CREATE TRIGGER IF NOT EXISTS telemetry_history_{operation.lower()}
                    AFTER {operation} ON telemetry BEGIN
                    UPDATE telemetry_history_generation SET token=lower(hex(randomblob(16))) WHERE id=1;
                    END''')
        print(f"[*] SQLite3 Sensor Logs Database initialized at: {SQLITE_DB_PATH}")
    finally:
        conn.close()

# Initialize SQLite3 database on startup
init_sqlite_db()

from backend.monitoring import register_monitoring
monitoring_service = register_monitoring(app, get_db_connection,
    os.path.join(os.path.dirname(os.path.abspath(SQLITE_DB_PATH)), '.ecotrack-monitoring-admin.key'))
atexit.register(monitoring_service.stop.set)
from backend.local_access import register_local_access
register_local_access(app, lambda: monitoring_service.admin_token)

# ===== EXTRA TREES RESEARCH-ESTIMATE SERVICE =====
from backend.energy_prediction import EnergyPredictor, PredictionError

energy_predictor = EnergyPredictor(os.path.join(
    PROJECT_ROOT, 'backend', 'ml', 'control_extra_trees'))
additional_energy_predictors = {
    model: EnergyPredictor(os.path.join(PROJECT_ROOT, 'backend', 'ml', 'control_' + model), model)
    for model in ('random_forest', 'xgboost')
}


def selected_energy_predictor(model=None):
    if model is None or model == 'extra_trees':
        return energy_predictor
    if isinstance(model, str) and model in additional_energy_predictors:
        return additional_energy_predictors[model]
    raise PredictionError('Choose Extra Trees, Random Forest or XGBoost.', 404, 'MODEL_NOT_AVAILABLE')


def model_readiness():
    return {model: selected_energy_predictor(model).health() for model in EnergyPredictor.MODELS}


def prediction_error_response(error):
    return {'error': str(error), 'error_code': error.code,
            'model': EnergyPredictor.MODEL_ID,
            'available_models': [key for key, value in model_readiness().items()
                                 if value.get('prediction_status') == 'research_estimate_ready'],
            'prediction_status': 'unavailable',
            'physical_accuracy_validated': False}, error.status


class HealthResource(Resource):
    """Report actual model readiness without representing estimates as telemetry."""
    def get(self):
        models = model_readiness()
        ready = [key for key, value in models.items() if value.get('prediction_status') == 'research_estimate_ready']
        return {
            'status': 'healthy',
            'service': 'EcoTrack Machine Learning Backend',
            'timestamp': datetime.now().isoformat(),
            'version': '3.0.0',
            **energy_predictor.health(),
            'models_available': ready, 'energy_prediction_models': ready, 'model_status': models
        }, 200


class PredictionFeaturesResource(Resource):
    """The exact inputs, reference scope and explicit modeled scenarios."""
    def get(self):
        try:
            model = request.args.get('model', EnergyPredictor.MODEL_ID)
            return selected_energy_predictor(model).features(model), 200
        except PredictionError as error:
            return prediction_error_response(error)
        except Exception:
            app.logger.exception('Extra Trees feature contract unavailable')
            return {'error': 'Extra Trees feature contract unavailable',
                    'prediction_status': 'unavailable'}, 503


class PredictionMetricsResource(Resource):
    """Return the stored test evaluation against generated targets only."""
    def get(self):
        try:
            model = request.args.get('model', EnergyPredictor.MODEL_ID)
            return selected_energy_predictor(model).metrics(model), 200
        except PredictionError as error:
            return prediction_error_response(error)
        except Exception:
            app.logger.exception('Extra Trees metrics unavailable')
            return {'error': 'Extra Trees metrics unavailable',
                    'prediction_status': 'unavailable'}, 503


class EnergyPredictionResource(Resource):
    """Estimate a fixed future hour; never write predictions into sensor history."""
    def post(self):
        try:
            data = request.get_json(silent=True)
            return selected_energy_predictor(data.get('model') if isinstance(data, dict) else None).predict(data), 200
        except PredictionError as error:
            return prediction_error_response(error)
        except Exception:
            app.logger.exception('Extra Trees estimate failed')
            return {'error': 'Extra Trees estimate unavailable',
                    'prediction_status': 'unavailable'}, 503


class RecordedEnergyPredictionResource(Resource):
    """Use recorded control columns with the existing trained reference model."""
    def post(self):
        try:
            data = request.get_json(silent=True)
            return selected_energy_predictor(data.get('model') if isinstance(data, dict) else None).predict_recorded(data), 200
        except PredictionError as error:
            return prediction_error_response(error)
        except Exception:
            app.logger.exception('Recorded-column Extra Trees estimate failed')
            return {'error': 'Recorded-column estimate unavailable',
                    'prediction_status': 'unavailable'}, 503


# ===== SQLITE3 TELEMETRY SENSOR LOGS ENDPOINTS =====

def row_to_dict(row):
    """Convert a sqlite3.Row object to a dictionary with proper types."""
    if row is None:
        return None
    d = {key:value for key,value in dict(row).items() if 'pressure' not in key.lower()}
    if d.get("control_snapshot"):
        d["control_snapshot"] = json.loads(d["control_snapshot"])
    # Ensure numerical fields are floats
    for field in ('temperature', 'rotation_rpm', 'battery', 'rssi'):
        if field in d and d[field] is not None:
            try:
                d[field] = float(d[field])
            except (ValueError, TypeError):
                pass
    return d


def normalize_logged_ac_state(item):
    """Preserve explicit feedback; temperature and connectivity do not report AC power."""
    value = next((item[field] for field in ('ac_on', 'acOn', 'power_state', 'powerState', 'ac_state', 'acState')
                  if item.get(field) is not None), None)
    if value is True or value == 1:
        return 1
    if value is False or value == 0:
        return 0
    if value is not None:
        state = str(value).strip().lower().replace('_', ' ').replace('-', ' ')
        if state in ('on', 'true', '1', 'cooling', 'active cooling', 'fan only', 'running'):
            return 1
        if state in ('off', 'false', '0', 'standby', 'idle', 'stopped'):
            return 0
    return None


def serialize_control_snapshot(value):
    if value is None:
        return None
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError('Control snapshot must be an object')
    return json.dumps(value, separators=(',', ':'))


def normalize_telemetry_timestamp(value):
    # Store comparable UTC timestamps; malformed timestamps are not telemetry.
    try:
        if not isinstance(value, str):
            raise ValueError('Telemetry timestamp must be text')
        logged = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if logged.tzinfo is None:
            logged = logged.replace(tzinfo=timezone.utc)
        return logged.astimezone(timezone.utc).isoformat()
    except (ValueError, TypeError, OverflowError) as error:
        raise ValueError('Telemetry timestamp must be a representable date and time') from error


def telemetry_reset_at(conn):
    row = conn.execute('SELECT deleted_through FROM telemetry_local_reset WHERE id=1').fetchone()
    return normalize_telemetry_timestamp(row[0]) if row else None


def reset_local_telemetry():
    # Clear analytics history and persist the boundary against old cloud imports.
    with _telemetry_sync_lock:
        conn = get_db_connection()
        try:
            with conn:
                conn.execute('BEGIN IMMEDIATE')
                cutoff = datetime.now(timezone.utc).isoformat()
                previous = telemetry_reset_at(conn)
                if previous and previous > cutoff:
                    cutoff = previous
                removed = conn.execute('DELETE FROM telemetry').rowcount
                conn.execute('''INSERT INTO telemetry_local_reset (id,deleted_through) VALUES (1,?)
                    ON CONFLICT(id) DO UPDATE SET deleted_through=excluded.deleted_through''', (cutoff,))
                conn.execute('''INSERT INTO cloud_sync_state VALUES ('telemetry',?,'')
                    ON CONFLICT(source) DO UPDATE SET cursor_created=excluded.cursor_created,cursor_id=excluded.cursor_id''', (cutoff,))
            return {'success': True, 'deleted_count': removed, 'reset_at': cutoff}
        finally:
            conn.close()


def import_cloud_telemetry(records, checkpoint=None, *, verified_cloud=False, checkpoint_source='telemetry'):
    """Idempotent import of real cloud rows, preserving missing measurements and AC state."""
    conn = get_db_connection()
    inserted = 0
    verified_records = []
    conflicts = []
    try:
        with conn:
            conn.execute('BEGIN IMMEDIATE')
            cutoff = telemetry_reset_at(conn)
            for item in records:
                if not isinstance(item, dict) or not item.get('id') or not item.get('created'):
                    raise ValueError('Cloud telemetry must have an id and created timestamp')
                created = normalize_telemetry_timestamp(item['created'])
                if cutoff and created <= cutoff:
                    continue
                rotation_quality = item.get('rotation_quality')
                if rotation_quality not in (None,'ok','missing','fault'):
                    raise ValueError('Invalid rotation_quality')
                def measurement(field):
                    value = item.get(field)
                    if value is None:
                        return None
                    if isinstance(value,bool): raise ValueError(f'Invalid cloud measurement: {field}')
                    value = float(value)
                    if not np.isfinite(value):
                        raise ValueError(f'Invalid cloud measurement: {field}')
                    if field == 'rotation_rpm' and value < 0: raise ValueError('rotation_rpm must be nonnegative')
                    if field == 'rotation_rpm' and rotation_quality in ('missing','fault'): return None
                    return value
                cadence = measurement('interval_seconds')
                if cadence is not None and cadence <= 0:
                    raise ValueError('Cloud interval_seconds must be positive')
                node_id = item.get('node_id') or item.get('sensor_name')
                columns = ('id','node_id','sensor_name','room_name','floor_name','building_name','aircon_type',
                    'temperature','battery','rssi','status','created','updated','ac_on','interval_seconds',
                    'event_type','wake_time','sleep_time','aircon_id','control_snapshot','ac_state',
                    'rotation_rpm','rotation_quality','observed_at','boot_id','sequence')
                values = (
                    item['id'], node_id, item.get('sensor_name') or node_id,
                    item.get('room_name') or 'Unassigned', item.get('floor_name') or 'Unassigned',
                    item.get('building_name') or 'Unassigned', item.get('aircon_type'),
                    measurement('temperature'), measurement('battery'),
                    measurement('rssi'), item.get('status') or 'unknown', created, item.get('updated') or created,
                    normalize_logged_ac_state(item), cadence, item.get('event_type'),
                    item.get('wake_time'), item.get('sleep_time'), item.get('aircon_id'),
                    serialize_control_snapshot(item.get('control_snapshot')), item.get('ac_state'),
                    measurement('rotation_rpm'), item.get('rotation_quality'),
                    normalize_telemetry_timestamp(item['observed_at']) if item.get('observed_at') else None,item.get('boot_id'),item.get('sequence') )
                if verified_cloud:
                    previous = conn.execute('SELECT ' + ','.join(columns) + ' FROM telemetry WHERE id=?', (item['id'],)).fetchone()
                    conflict = False
                    if previous:
                        for field, expected in zip(columns, values):
                            actual = previous[field]
                            if field == 'control_snapshot':
                                actual = json.loads(actual) if actual else None
                                expected = json.loads(expected) if expected else None
                            if actual != expected:
                                conflict = True
                                break
                    if conflict:
                        conflicts.append(item['id'])
                        continue
                    payload = json.dumps(item, sort_keys=True, allow_nan=False, separators=(',', ':'))
                    receipt = conn.execute('SELECT payload FROM telemetry_cloud_receipts WHERE id=?', (item['id'],)).fetchone()
                    if receipt and json.loads(receipt['payload']) != item:
                        conflicts.append(item['id'])
                        continue
                    conn.execute('INSERT INTO telemetry_cloud_receipts(id,payload) VALUES(?,?) '
                        'ON CONFLICT(id) DO UPDATE SET cleaned_at=NULL', (item['id'], payload))
                cursor = conn.execute('''INSERT OR IGNORE INTO telemetry (
                    id,node_id,sensor_name,room_name,floor_name,building_name,aircon_type,
                    temperature,battery,rssi,status,created,updated,ac_on,
                    interval_seconds,event_type,wake_time,sleep_time,aircon_id,control_snapshot,ac_state,rotation_rpm,rotation_quality,observed_at,boot_id,sequence
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''', values)
                inserted += cursor.rowcount
                if verified_cloud and item.get('observed_at'):
                    # Never elevate the existing untrusted local transfer/POST routes.
                    # Retain only actual values fetched by the authenticated cloud reader.
                    actual = {key:item.get(key) for key in ('id','node_id','observed_at','interval_seconds','temperature',
                        'rotation_rpm','rotation_quality','boot_id','sequence','battery','rssi','status')}
                    actual['control_snapshot'] = json.loads(values[19]) if values[19] else None
                    actual['temperature'] = measurement('temperature')
                    actual['rotation_rpm'] = measurement('rotation_rpm')
                    actual['observed_at'] = normalize_telemetry_timestamp(item['observed_at'])
                    conn.execute('''INSERT INTO telemetry_monitor_sources VALUES(?,?,?) ON CONFLICT(source_id)
                        DO UPDATE SET node_id=excluded.node_id,payload=excluded.payload''',
                        (item['id'],node_id,json.dumps(actual,allow_nan=False)))
                    verified_records.append(actual)
            if checkpoint:
                conn.execute('''INSERT INTO cloud_sync_state VALUES (?,?,?)
                    ON CONFLICT(source) DO UPDATE SET cursor_created=excluded.cursor_created,cursor_id=excluded.cursor_id''',
                    (checkpoint_source, *checkpoint))
        # The monitoring copy is independently idempotent and keeps unknown power unknown.
        if verified_cloud:
            monitoring_service.bridge_cloud(verified_records)
        return {'transferred': inserted, 'skipped': len(records) - inserted, 'conflicts': conflicts}
    finally:
        conn.close()


_telemetry_sync_lock = threading.Lock()
_telemetry_sync_stop = threading.Event()
_telemetry_sync_thread = None
_telemetry_sync_status = {'running': False, 'last_success': None, 'error': None, 'transferred': 0,
    'cleaned': 0, 'cleanup_pending': 0, 'cleanup_error': None, 'backlog_error': None, 'import_conflict': None}


def cleanup_cloud_telemetry(url):
    """Acknowledge only authenticated rows whose full source was durably archived."""
    conn = get_db_connection()
    try:
        checkpoint = conn.execute("SELECT cursor_id FROM cloud_sync_state WHERE source='telemetry_cleanup'").fetchone()
        after = checkpoint['cursor_id'] if checkpoint else ''
        query = ("SELECT r.id,r.payload FROM telemetry_cloud_receipts r JOIN telemetry t ON t.id=r.id "
                 "WHERE r.cleaned_at IS NULL AND r.id>? ORDER BY r.id LIMIT 100")
        pending = conn.execute(query, (after,)).fetchall()
        if not pending and after:
            pending = conn.execute(query, ('',)).fetchall()
        error, cleaned = None, 0
        if pending:
            try:
                key = os.getenv('SUPABASE_SERVICE_ROLE_KEY')
                if not key:
                    raise ValueError('Cloud cleanup requires the backend service-role credential; readings remain in Supabase.')
                ids = {row['id'] for row in pending}
                # Retry projection after any failure between the archive commit and cleanup.
                placeholders = ','.join('?' for _ in ids)
                sources = conn.execute('SELECT payload FROM telemetry_monitor_sources WHERE source_id IN (' + placeholders + ')', tuple(ids)).fetchall()
                monitoring_service.bridge_cloud([json.loads(row['payload']) for row in sources])
                response = requests.post(url + '/rest/v1/rpc/ecotrack_ack_telemetry',
                    headers={'apikey': key, 'Authorization': 'Bearer ' + key},
                    json={'p_records': [json.loads(row['payload']) for row in pending]}, timeout=(10, 30))
                response.raise_for_status()
                result = response.json()
                groups = [result.get(field) for field in ('acknowledged_ids','deleted_ids','changed_ids')] if isinstance(result, dict) else []
                if len(groups) != 3 or any(not isinstance(group, list) or any(not isinstance(value, str) for value in group) for group in groups):
                    raise ValueError('Invalid cloud cleanup acknowledgement')
                acknowledged, deleted, changed = map(set, groups)
                if acknowledged | changed != ids or acknowledged & changed or not deleted <= acknowledged:
                    raise ValueError('Cloud cleanup acknowledgement does not match the archived records')
                with conn:
                    conn.executemany('UPDATE telemetry_cloud_receipts SET cleaned_at=? WHERE id=?',
                        [(datetime.now(timezone.utc).isoformat(), identifier) for identifier in acknowledged])
                cleaned = len(deleted)
                if changed:
                    error = 'Cloud readings changed after import; their rows were retained.'
            except (requests.RequestException, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                error = str(exc)
            # Rotate failed/changed rows so other committed receipts can still be cleaned.
            with conn:
                conn.execute("INSERT INTO cloud_sync_state VALUES ('telemetry_cleanup','',?) "
                    "ON CONFLICT(source) DO UPDATE SET cursor_id=excluded.cursor_id", (pending[-1]['id'],))
        remaining = conn.execute('SELECT COUNT(*) FROM telemetry_cloud_receipts r JOIN telemetry t ON t.id=r.id '
            'WHERE r.cleaned_at IS NULL').fetchone()[0]
        return {'cleaned': cleaned, 'cleanup_pending': remaining, 'cleanup_error': error}
    finally:
        conn.close()


def sync_cloud_telemetry_once():
    """Import new readings and sweep delayed/backlogged rows before acknowledged cleanup."""
    with _telemetry_sync_lock:
        url = os.getenv('SUPABASE_URL', '').rstrip('/')
        key = os.getenv('SUPABASE_SERVICE_ROLE_KEY') or os.getenv('SUPABASE_ANON_KEY') or os.getenv('SUPABASE_KEY')
        if not url or not key:
            raise ValueError('Supabase telemetry sync credentials are not configured')
        conn = get_db_connection()
        try:
            checkpoints = {row['source']: dict(row) for row in conn.execute('SELECT * FROM cloud_sync_state')}
            cutoff = telemetry_reset_at(conn)
        finally:
            conn.close()
        headers = {'apikey': key, 'Authorization': 'Bearer ' + key}
        def read_page(source):
            params = {'select': '*', 'order': 'created.asc,id.asc', 'limit': '500'}
            if cutoff:
                params['created'] = f'gt.{cutoff}'
            checkpoint = checkpoints.get(source)
            if checkpoint:
                created = checkpoint['cursor_created']
                record_id = checkpoint['cursor_id'].replace('\\', '\\\\').replace('"', '\\"')
                params['or'] = f'(created.gt.{created},and(created.eq.{created},id.gt."{record_id}"))'
            response = requests.get(url + '/rest/v1/telemetry', params=params, headers=headers, timeout=(10, 30))
            response.raise_for_status()
            records = response.json()
            if not isinstance(records, list):
                raise ValueError('Supabase telemetry response must be an array')
            return records
        records = read_page('telemetry')
        checkpoint = (records[-1]['created'], records[-1]['id']) if records else None
        result = import_cloud_telemetry(records, checkpoint, verified_cloud=True)
        import_conflict = 'Cloud telemetry conflict with local history; cloud rows retained.' if result['conflicts'] else None
        backlog_error, backlog_fetched = None, 0
        if len(records) < 500:
            try:
                backlog = read_page('telemetry_backlog')
                backlog_fetched = len(backlog)
                # An old conflict must not prevent other delayed readings from being saved.
                for row in backlog:
                    try:
                        saved = import_cloud_telemetry([row], verified_cloud=True)
                        result['transferred'] += saved['transferred']
                        if saved['conflicts']:
                            backlog_error = 'Cloud telemetry conflict with local history; cloud rows retained.'
                    except (ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                        backlog_error = str(exc)
                with closing(get_db_connection()) as conn:
                    if backlog:
                        conn.execute("INSERT INTO cloud_sync_state VALUES ('telemetry_backlog',?,?) "
                            "ON CONFLICT(source) DO UPDATE SET cursor_created=excluded.cursor_created,cursor_id=excluded.cursor_id",
                            (normalize_telemetry_timestamp(backlog[-1]['created']), backlog[-1]['id']))
                    else:
                        conn.execute("DELETE FROM cloud_sync_state WHERE source='telemetry_backlog'")
                    conn.commit()
            except (requests.RequestException, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                backlog_error = str(exc)
        cleanup = cleanup_cloud_telemetry(url)
        _telemetry_sync_status.update(last_success=datetime.now(timezone.utc).isoformat(), error=None,
            transferred=_telemetry_sync_status['transferred'] + result['transferred'], backlog_error=backlog_error, import_conflict=import_conflict, **cleanup)
        return {**result, 'fetched': len(records), 'backlog_fetched': backlog_fetched, 'backlog_error': backlog_error, 'import_conflict': import_conflict, **cleanup}


def sync_cloud_device_events_once():
    """Archive private IR event staging rows before acknowledging their exact IDs."""
    url = os.getenv('SUPABASE_URL', '').rstrip('/')
    key = os.getenv('SUPABASE_SERVICE_ROLE_KEY')
    if not url or not key:
        return 0
    endpoint = url + '/rest/v1/ecotrack_ac_device_events'
    headers = {'apikey': key, 'Authorization': 'Bearer ' + key}
    response = requests.get(endpoint, headers=headers, timeout=(10, 30), params={
        'select': 'id,node_id,device_id,aircon_id,observed_at,event_type,detail',
        'order': 'observed_at.asc,id.asc', 'limit': '100'})
    if response.status_code == 404 and response.json().get('code') == 'PGRST205':
        return 0  # Older cloud deployments have no staging table yet.
    response.raise_for_status()
    records = response.json()
    if not isinstance(records, list):
        raise ValueError('Invalid cloud AC device events response.')
    archived = monitoring_service.archive_device_events(records) if records else []
    if archived:
        ids = ','.join(f'"{identifier}"' for identifier in archived)
        acknowledged = requests.delete(endpoint, headers=headers, timeout=(10, 30), params={'id': f'in.({ids})'})
        acknowledged.raise_for_status()
    if len(archived) != len(records):
        raise ValueError('Invalid or conflicting AC device events were retained in Supabase.')
    return len(archived)


def start_telemetry_sync():
    """Run automatic cloud ingestion independently of an open dashboard page."""
    global _telemetry_sync_thread
    if _telemetry_sync_thread and _telemetry_sync_thread.is_alive():
        return
    if os.getenv('ECOTRACK_TELEMETRY_SYNC', '1').lower() in ('0', 'false'):
        return
    def run():
        failures = 0
        _telemetry_sync_status['running'] = True
        try:
            while not _telemetry_sync_stop.is_set():
                try:
                    device_events = sync_cloud_device_events_once()
                    _telemetry_sync_status['device_event_error'] = None
                except (requests.RequestException, ValueError, TypeError, AttributeError, sqlite3.Error) as exc:
                    device_events = 0
                    _telemetry_sync_status['device_event_error'] = str(exc)
                try:
                    result = sync_cloud_telemetry_once()
                    if failures:
                        print('[Telemetry Sync] Cloud connection restored; synchronization resumed.')
                    failures = 0
                    wait_seconds = 1 if device_events == 100 or result['fetched'] == 500 or result.get('backlog_fetched') == 500 or (result.get('cleanup_pending') and not result.get('cleanup_error')) else 15
                except (requests.RequestException, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                    failures += 1
                    connection_failure = isinstance(exc, (requests.ConnectionError, requests.Timeout))
                    message = 'Cloud telemetry connection unavailable. Local history is preserved; synchronization will retry automatically.' if connection_failure else str(exc)
                    _telemetry_sync_status['error'] = message
                    wait_seconds = min(300, 2 ** min(failures, 9)) if connection_failure else min(300, 15 * (2 ** min(failures - 1, 5)))
                    if failures == 1:
                        print(f'[Telemetry Sync] {message} Retrying in {wait_seconds}s.')
                _telemetry_sync_stop.wait(wait_seconds)
        finally:
            _telemetry_sync_status['running'] = False
    _telemetry_sync_stop.clear()
    _telemetry_sync_thread = threading.Thread(target=run, name='ecotrack-telemetry-sync', daemon=True)
    _telemetry_sync_thread.start()


atexit.register(_telemetry_sync_stop.set)


def count_cloud_pending():
    url = os.getenv('SUPABASE_URL', '').rstrip('/')
    key = os.getenv('SUPABASE_SERVICE_ROLE_KEY')
    if not url or not key:
        raise ValueError('Cloud backlog unavailable')
    response = requests.head(url + '/rest/v1/telemetry', params={'select': 'id'},
        headers={'apikey': key, 'Authorization': 'Bearer ' + key, 'Prefer': 'count=exact', 'Range': '0-0'}, timeout=(5, 10))
    response.raise_for_status()
    return int(response.headers.get('Content-Range', '').rsplit('/', 1)[1])


from backend.history_health import HistoryHealth
history_health = HistoryHealth(SQLITE_DB_PATH, get_db_connection, lambda: _telemetry_sync_status, cloud_count=count_cloud_pending)
app.config['HISTORY_HEALTH'] = history_health
atexit.register(history_health.stop.set)


class TelemetryHealthResource(Resource):
    def get(self):
        if not ip_address(request.remote_addr or '0.0.0.0').is_loopback:
            return {'error': 'Read history health through the local desktop.'}, 403
        return history_health.status(), 200


class TelemetrySyncResource(Resource):
    def get(self):
        return dict(_telemetry_sync_status), 200


TELEMETRY_FIELDS = {
    'id', 'node_id', 'sensor_name', 'room_name', 'floor_name', 'building_name', 'aircon_type',
    'temperature', 'rotation_rpm', 'rotation_quality', 'observed_at', 'battery', 'rssi', 'status', 'created', 'updated',
    'event_type', 'interval_seconds', 'wake_time', 'sleep_time', 'ac_on', 'aircon_id',
    'control_snapshot', 'ac_state'
}


class TelemetryIdentityConflict(ValueError):
    pass


def telemetry_measurement(item, field, alias=None):
    value = item.get(field, item.get(alias) if alias else None)
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(f'{field} must be finite')
    try:
        value = float(value)
    except OverflowError as error:
        raise ValueError(f'{field} must be finite') from error
    if not np.isfinite(value):
        raise ValueError(f'{field} must be finite')
    if field == 'rotation_rpm' and value < 0: raise ValueError('rotation_rpm must be nonnegative')
    return value


def compile_telemetry_filter(expression):
    """Translate collection filters to parameterized SQL; reject unsupported syntax."""
    if not expression:
        return '', []
    expression = expression.strip()
    if len(expression) > 4096:
        raise ValueError('Telemetry filter is too long')
    pattern = re.compile(r"""\s*(?:(\|\||&&|\(|\)|>=|<=|!=|=|>|<)|([A-Za-z_]\w*(?:\.\w+)?)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(-?\d+(?:\.\d+)?))""")
    tokens, offset = [], 0
    while offset < len(expression):
        match = pattern.match(expression, offset)
        if not match:
            raise ValueError('Unsupported telemetry filter syntax')
        tokens.append(next((kind, value) for kind, value in enumerate(match.groups()) if value is not None))
        offset = match.end()
    index, parameters = 0, []
    def peek(value):
        return index < len(tokens) and tokens[index][1] == value
    def atom(depth):
        nonlocal index
        if depth > 32:
            raise ValueError('Telemetry filter is too deeply nested')
        if peek('('):
            index += 1
            result = disjunction(depth + 1)
            if not peek(')'):
                raise ValueError('Unbalanced telemetry filter')
            index += 1
            return '(' + result + ')'
        if index + 2 >= len(tokens):
            raise ValueError('Incomplete telemetry filter')
        field, operator, literal = tokens[index:index + 3]
        index += 3
        column = 'sensor_name' if field[1] == 'node_id.name' else field[1]
        if field[0] != 1 or column not in TELEMETRY_FIELDS or operator[1] not in ('=', '!=', '>=', '<=', '>', '<'):
            raise ValueError('Unsupported telemetry filter field or operator')
        if literal[0] == 2:
            value = json.loads(literal[1]) if literal[1][0] == '"' else re.sub(r"\\(.)", r"\1", literal[1][1:-1])
        elif literal[0] == 3:
            value = float(literal[1])
        elif literal[0] == 1 and literal[1].lower() in ('true', 'false', 'null'):
            value = {'true': 1, 'false': 0, 'null': None}[literal[1].lower()]
        else:
            raise ValueError('Telemetry filter values must be quoted strings, numbers, booleans or null')
        sql_operator = {'=': 'IS', '!=': 'IS NOT'}.get(operator[1], operator[1]) if value is None else operator[1]
        parameters.append(value)
        return f'"{column}" {sql_operator} ?'
    def conjunction(depth):
        nonlocal index
        result = atom(depth)
        while peek('&&'):
            index += 1
            result += ' AND ' + atom(depth)
        return result
    def disjunction(depth):
        nonlocal index
        result = conjunction(depth)
        while peek('||'):
            index += 1
            result += ' OR ' + conjunction(depth)
        return result
    result = disjunction(0)
    if index != len(tokens):
        raise ValueError('Unsupported telemetry filter syntax')
    return '(' + result + ')', parameters


class TelemetryListResource(Resource):
    """
    CRUD & Querying for Sensor Data Logs in SQLite3.
    Supports pagination, filtering by node, room, date, and time.
    """
    def get(self):
        try:
            page = int(request.args.get('page', 1))
            per_page = int(request.args.get('perPage', request.args.get('limit', 50)))
            sort = request.args.get('sort', '-created')
            column = sort.lstrip('-')
            if page < 1 or per_page < 0 or column not in TELEMETRY_FIELDS:
                raise ValueError('Invalid telemetry pagination or sort')
            filter_sql, filter_params = compile_telemetry_filter(request.args.get('filter'))
            history = request.args.get('history') == '1'
            cursor = request.args.get('cursor', '')
            if cursor and not re.fullmatch(r'[0-9a-f]{32}:\d+', cursor):
                raise ValueError('Invalid history cursor')
            if history and (per_page != 0 or page != 1 or any(request.args.get(k) for k in
                    ('filter', 'node_id', 'node', 'sensor_name', 'date', 'start_time', 'end_time'))):
                raise ValueError('Incremental history requires an unfiltered complete snapshot')
        except (ValueError, TypeError) as error:
            return {'error': str(error)}, 400
        node_id = request.args.get('node_id', request.args.get('node', None))
        sensor_name = request.args.get('sensor_name', None)
        date_key = request.args.get('date', None)
        start_time = request.args.get('start_time', None)
        end_time = request.args.get('end_time', None)

        query = "SELECT * FROM telemetry WHERE 1=1"
        count_query = "SELECT COUNT(*) FROM telemetry WHERE 1=1"
        params = []
        count_params = []

        if filter_sql:
            query += ' AND ' + filter_sql
            count_query += ' AND ' + filter_sql
            params.extend(filter_params)
            count_params.extend(filter_params)

        if node_id:
            query += " AND (node_id = ? OR sensor_name = ?)"
            count_query += " AND (node_id = ? OR sensor_name = ?)"
            params.extend([node_id, node_id])
            count_params.extend([node_id, node_id])

        if sensor_name:
            query += " AND sensor_name = ?"
            count_query += " AND sensor_name = ?"
            params.append(sensor_name)
            count_params.append(sensor_name)

        if date_key and date_key != 'all':
            query += " AND created LIKE ?"
            count_query += " AND created LIKE ?"
            params.append(f"{date_key}%")
            count_params.append(f"{date_key}%")

        if start_time and end_time:
            # Filter by time substring (HH:MM)
            query += " AND strftime('%H:%M', created) >= ? AND strftime('%H:%M', created) <= ?"
            count_query += " AND strftime('%H:%M', created) >= ? AND strftime('%H:%M', created) <= ?"
            params.extend([start_time, end_time])
            count_params.extend([start_time, end_time])

        direction = 'DESC' if sort.startswith('-') else 'ASC'
        query += f' ORDER BY "{column}" {direction}, id {direction}'

        conn = get_db_connection()
        try:
            conn.execute('BEGIN')  # The rows and cursor must describe the same snapshot.
            generation = conn.execute('SELECT token FROM telemetry_history_generation WHERE id=1').fetchone()[0]
            history_count, last_rowid = conn.execute('SELECT COUNT(*), COALESCE(MAX(rowid),0) FROM telemetry').fetchone()
            history_cursor = f'{generation}:{last_rowid}'
            full_history = True
            if history and cursor:
                token, after = cursor.split(':')
                if token == generation and int(after) <= last_rowid:
                    full_history = False
                    # Insert before ORDER BY to keep the existing indexed sort contract.
                    query = query.replace(' ORDER BY ', ' AND rowid > ? ORDER BY ', 1)
                    params.append(int(after))
            total_items = conn.execute(count_query, count_params).fetchone()[0]

            if per_page > 0:
                offset = (page - 1) * per_page
                query += " LIMIT ? OFFSET ?"
                params.extend([per_page, offset])

            rows = conn.execute(query, params).fetchall()
            items = [row_to_dict(r) for r in rows]

            total_pages = 1 if per_page == 0 else max(1, (total_items + per_page - 1) // per_page)

            return {
                "items": items,
                "totalItems": total_items,
                "history_total": history_count,
                "history_cursor": history_cursor,
                "history_revision": f'{history_cursor}:{history_count}',
                "history_full": full_history,
                "reset_at": telemetry_reset_at(conn),
                "page": page,
                "perPage": per_page,
                "totalPages": total_pages
            }, 200
        except Exception as e:
            return {"error": str(e)}, 500
        finally:
            conn.close()

    def post(self):
        """Insert single or multiple telemetry sensor logs into SQLite3."""
        payload = request.get_json(silent=True)
        if not isinstance(payload, (dict, list)) or not payload:
            return {'error': 'Telemetry payload must contain a record or records'}, 400
        if isinstance(payload, list):
            items_to_insert = payload
        else:
            items_to_insert = [payload]

        now_iso = datetime.now(timezone.utc).isoformat()
        inserted_items = []
        skipped_items = 0

        conn = get_db_connection()
        try:
            with conn:
                conn.execute('BEGIN IMMEDIATE')
                cutoff = telemetry_reset_at(conn)
                for item in items_to_insert:
                    if not isinstance(item, dict) or not item:
                        raise ValueError('Each telemetry record must be an object')
                    for field in ('id', 'node_id', 'sensor_name', 'name', 'room_name', 'floor_name',
                                  'building_name', 'aircon_type', 'status', 'aircon_id', 'ac_state',
                                  'event_type', 'wake_time', 'sleep_time'):
                        if item.get(field) is not None and not isinstance(item[field], str):
                            raise ValueError(f'{field} must be a string')
                    if item.get('id') is not None and not item['id'].strip():
                        raise ValueError('id must be a nonempty string')
                    record_id = item.get('id') or f"telem_{uuid.uuid4().hex[:12]}"
                    node_id = item.get('node_id') or item.get('sensor_name')
                    if not node_id or not node_id.strip():
                        raise ValueError('Telemetry must identify a node')
                    sensor_name = item.get('sensor_name') or item.get('name') or node_id
                    room_name = item.get('room_name') or 'Unassigned'
                    floor_name = item.get('floor_name') or 'Unassigned'
                    building_name = item.get('building_name') or 'Unassigned'
                    aircon_type = item.get('aircon_type')
                    temperature = telemetry_measurement(item, 'temperature', 'temp')
                    rotation_rpm = telemetry_measurement(item, 'rotation_rpm')
                    rotation_quality = item.get('rotation_quality')
                    if rotation_quality not in (None, 'ok', 'missing', 'fault'): raise ValueError('Invalid rotation_quality')
                    if rotation_quality in ('fault','missing'): rotation_rpm = None
                    observed_at = normalize_telemetry_timestamp(item['observed_at']) if item.get('observed_at') is not None else None
                    battery = telemetry_measurement(item, 'battery')
                    rssi = telemetry_measurement(item, 'rssi')
                    status = item.get('status') or 'unknown'
                    created = normalize_telemetry_timestamp(now_iso if item.get('created') is None else item['created'])
                    if cutoff and created <= cutoff:
                        raise ValueError('Telemetry timestamp is at or before the analytics reset')
                    updated = normalize_telemetry_timestamp(now_iso if item.get('updated') is None else item['updated'])
                    ac_on = normalize_logged_ac_state(item)
                    if isinstance(item.get('interval_seconds'), bool):
                        raise ValueError('interval_seconds must be numeric')
                    try:
                        interval_seconds = float(item.get('interval_seconds'))
                        if not np.isfinite(interval_seconds) or interval_seconds <= 0:
                            interval_seconds = None
                    except (ValueError, TypeError, OverflowError):
                        interval_seconds = None

                    existing = conn.execute('SELECT * FROM telemetry WHERE id=?', (record_id,)).fetchone()
                    if existing is not None:
                        if existing['node_id'] != node_id:
                            raise TelemetryIdentityConflict('Telemetry record id belongs to another node')
                        inserted_items.append(row_to_dict(existing))
                        continue
                    # Preserve received OFF/unknown samples as evidence, just like cloud
                    # imports. Only the runtime calculation decides which intervals are
                    # confirmed ON; selected controls must never discard an OFF boundary.

                    conn.execute("""
                        INSERT OR IGNORE INTO telemetry (
                            id, node_id, sensor_name, room_name, floor_name, building_name,
                            aircon_type, temperature, battery, rssi, status, created, updated,
                            ac_on, interval_seconds, aircon_id, control_snapshot, ac_state,
                            event_type, wake_time, sleep_time, rotation_rpm, rotation_quality, observed_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """, (
                        record_id, node_id, sensor_name, room_name, floor_name, building_name,
                        aircon_type, temperature, battery, rssi, status, created, updated,
                        ac_on, interval_seconds, item.get("aircon_id"), serialize_control_snapshot(item.get("control_snapshot")), item.get("ac_state"),
                        item.get('event_type'), item.get('wake_time'), item.get('sleep_time'), rotation_rpm, rotation_quality, observed_at
                    ))

                    inserted_items.append({
                        "id": record_id,
                        "node_id": node_id,
                        "sensor_name": sensor_name,
                        "room_name": room_name,
                        "floor_name": floor_name,
                        "building_name": building_name,
                        "aircon_type": aircon_type,
                        "temperature": temperature,
                        "battery": battery,
                        "rssi": rssi,
                        "status": status,
                        "created": created,
                        "updated": updated,
                        "ac_on": ac_on,
                        "interval_seconds": interval_seconds,
                        "aircon_id": item.get("aircon_id"),
                        "control_snapshot": json.loads(serialize_control_snapshot(item.get("control_snapshot"))) if item.get("control_snapshot") is not None else None,
                        "ac_state": item.get("ac_state")
                    })

            inserted_items = [row_to_dict(conn.execute("SELECT * FROM telemetry WHERE id=?", (item["id"],)).fetchone()) for item in inserted_items]
            if len(inserted_items) == 1 and not isinstance(payload, list):
                return inserted_items[0], 201
            return {"items": inserted_items, "count": len(inserted_items), "skipped": skipped_items}, (201 if inserted_items else 200)
        except TelemetryIdentityConflict as error:
            return {'error': str(error)}, 409
        except (ValueError, TypeError) as e:
            return {'error': str(e)}, 400
        except Exception as e:
            return {"error": str(e)}, 500
        finally:
            conn.close()

    def delete(self):
        """Clear all or filtered telemetry sensor logs."""
        node_id = request.args.get('node_id')
        if not node_id:
            try:
                return reset_local_telemetry(), 200
            except Exception as error:
                return {'error': str(error)}, 500
        conn = get_db_connection()
        try:
            with conn:
                if node_id:
                    conn.execute("DELETE FROM telemetry WHERE node_id = ? OR sensor_name = ?", (node_id, node_id))
                else:
                    conn.execute("DELETE FROM telemetry")
            return {"success": True}, 200
        except Exception as e:
            return {"error": str(e)}, 500
        finally:
            conn.close()


class TelemetryItemResource(Resource):
    """Retrieve, update, or delete a single sensor log record by ID."""
    def get(self, item_id):
        conn = get_db_connection()
        try:
            row = conn.execute("SELECT * FROM telemetry WHERE id = ?", (item_id,)).fetchone()
            if not row:
                return {"error": f"Record {item_id} not found"}, 404
            return row_to_dict(row), 200
        finally:
            conn.close()

    def patch(self, item_id):
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict) or not payload:
            return {'error': 'Telemetry update must be a non-empty object'}, 400
        if payload.get('id', item_id) != item_id or set(payload) - TELEMETRY_FIELDS:
            return {'error': 'Unsupported telemetry update field or id'}, 400
        values = {key: value for key, value in payload.items() if key != 'id'}
        if not values:
            return {'error': 'No telemetry fields supplied'}, 400
        try:
            if 'node_id' in values and (not isinstance(values['node_id'], str) or not values['node_id'].strip()):
                raise ValueError('node_id must be a nonempty string')
            for field in ('temperature', 'rotation_rpm', 'battery', 'rssi', 'interval_seconds'):
                if field in values:
                    values[field] = telemetry_measurement(values, field)
            if values.get('interval_seconds') is not None and values['interval_seconds'] <= 0:
                raise ValueError('interval_seconds must be positive')
            if 'control_snapshot' in values:
                values['control_snapshot'] = serialize_control_snapshot(values['control_snapshot'])
            if 'ac_on' in values:
                values['ac_on'] = normalize_logged_ac_state(values)
            for field, value in values.items():
                if field not in ('temperature', 'rotation_rpm', 'battery', 'rssi', 'interval_seconds', 'ac_on', 'control_snapshot') and value is not None and not isinstance(value, str):
                    raise ValueError(f'{field} must be text or null')
            if values.get('rotation_quality') not in (None,'ok','missing','fault'):
                raise ValueError('Invalid rotation_quality')
            if values.get('rotation_quality') in ('missing','fault'):
                values['rotation_rpm'] = None
            if 'created' in values:
                values['created'] = normalize_telemetry_timestamp(values['created'])
            if values.get('observed_at') is not None:
                values['observed_at'] = normalize_telemetry_timestamp(values['observed_at'])
            values['updated'] = datetime.now(timezone.utc).isoformat()
        except (ValueError, TypeError) as error:
            return {'error': str(error)}, 400
        conn = get_db_connection()
        try:
            with conn:
                columns = ', '.join(f'"{field}"=?' for field in values)
                result = conn.execute(f'UPDATE telemetry SET {columns} WHERE id=?', [*values.values(), item_id])
                if not result.rowcount:
                    return {'error': 'Telemetry record not found'}, 404
            return row_to_dict(conn.execute('SELECT * FROM telemetry WHERE id=?', (item_id,)).fetchone()), 200
        finally:
            conn.close()

    def delete(self, item_id):
        conn = get_db_connection()
        try:
            with conn:
                conn.execute("DELETE FROM telemetry WHERE id = ?", (item_id,))
            return {"success": True}, 200
        finally:
            conn.close()


class TelemetryTransferResource(Resource):
    """
    Bulk transfer endpoint to ingest records from Supabase into SQLite3.
    """
    def post(self):
        data = request.get_json() or {}
        records = data.get('records', []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        if not records:
            return {"transferred": 0, "skipped": 0, "message": "No records provided"}, 200

        try:
            result = import_cloud_telemetry(records)
            conn = get_db_connection()
            try:
                total = conn.execute('SELECT COUNT(*) FROM telemetry').fetchone()[0]
            finally:
                conn.close()
            return {'success': True, **result, 'total_in_db': total}, 200
        except (ValueError, TypeError) as e:
            return {'error': str(e)}, 400
        except Exception as e:
            return {"error": str(e)}, 500


class HistoricalResource(Resource):
    """Returns historical time-series telemetry data for charts."""
    def get(self):
        conn = get_db_connection()
        try:
            rows = conn.execute("SELECT temperature,rotation_rpm,created FROM telemetry WHERE temperature IS NOT NULL OR rotation_rpm IS NOT NULL ORDER BY created ASC LIMIT 500").fetchall()
            return {
                "temperatures": [float(r['temperature']) if r['temperature'] is not None else None for r in rows],
                "rotations": [float(r['rotation_rpm']) if r['rotation_rpm'] is not None else None for r in rows],
                "timestamps": [r['created'] for r in rows]
            }, 200
        finally:
            conn.close()


def lookup_schedule_node(node_id):
    """Resolve a real controller IP using the configured Supabase registry."""
    url = os.getenv('SUPABASE_URL', '').rstrip('/')
    key = os.getenv('SUPABASE_SERVICE_ROLE_KEY') or os.getenv('SUPABASE_ANON_KEY') or os.getenv('SUPABASE_KEY')
    if not url or not key:
        return None
    headers = {'apikey': key, 'Authorization': f'Bearer {key}'}
    for field in ('name', 'id'):
        response = requests.get(f'{url}/rest/v1/nodes', headers=headers,
                                params={'select': '*', field: f'eq.{node_id}', 'limit': '1'}, timeout=(2, 4))
        response.raise_for_status()
        records = response.json()
        if records:
            return records[0]
    return None


def forward_schedule_interval(job_id, node_id, interval_seconds, supplied_ip=None, wake_time=None, sleep_time=None):
    """Background HTTP dispatch; cloud polling remains available when IP is unknown."""
    status, error, device_ip = 'pending_ip', None, supplied_ip
    try:
        if not device_ip:
            node = lookup_schedule_node(node_id)
            device_ip = node.get('ip_address') if node else None
        if device_ip:
            address = ip_address(device_ip)
            host = f'[{address}]' if address.version == 6 else str(address)
            schedule = {'interval_seconds': interval_seconds}
            if wake_time is not None and sleep_time is not None:
                schedule.update(wake_time=wake_time, sleep_time=sleep_time)
            response = requests.post(f'http://{host}/set-interval', json=schedule,
                                     timeout=(2, 4), allow_redirects=False)
            response.raise_for_status()
            acknowledgement = response.json()
            if not isinstance(acknowledgement, dict) or acknowledgement.get('success') is not True or acknowledgement.get('interval_ms') != interval_seconds * 1000:
                raise ValueError('Controller did not acknowledge the requested interval')
            status = 'sent'
    except (requests.RequestException, ValueError) as exc:
        status, error = 'failed', str(exc)
    conn = get_db_connection()
    try:
        with conn:
            conn.execute('UPDATE schedule_dispatches SET status=?, error=?, ip=?, updated=? WHERE id=?',
                         (status, error, device_ip, datetime.now(timezone.utc).isoformat(), job_id))
    finally:
        conn.close()
    print(f'[Hardware Schedule] Node {node_id}: {status}' + (f' ({error})' if error else ''))


class SetSleepScheduleResource(Resource):
    """
    Queue hardware sleep interval & wake schedule synchronization for an AC controller node.
    """
    def post(self):
        data = request.get_json(force=True, silent=True) or request.form.to_dict() or {}
        if not isinstance(data, dict):
            return {'error': 'Schedule payload must be an object'}, 400
        node_id = data.get('node_id') or data.get('node')
        wake_time = data.get('wake_time', '06:00')
        sleep_time = data.get('sleep_time', '22:00')
        if not node_id:
            return {"error": "node_id is required"}, 400
        try:
            raw_interval = data.get('sleep_seconds', data.get('sleep_duration', 900))
            if isinstance(raw_interval, bool):
                raise ValueError('sleep_seconds must be numeric')
            interval = float(raw_interval)
            if not np.isfinite(interval) or not interval.is_integer() or not 1 <= interval <= 4294967:
                raise ValueError('sleep_seconds must be a whole number between 1 and 4294967')
            sleep_seconds = int(interval)
            for field in ('ip', 'ip_address'):
                if data.get(field) is not None and not isinstance(data[field], str):
                    raise ValueError(f'{field} must be an IP address string')
            device_ip = data.get('ip') or data.get('ip_address')
            if device_ip:
                device_ip = str(ip_address(device_ip))
            if not isinstance(node_id, str) or not node_id.strip():
                raise ValueError('node_id must be a nonempty string')
            if not all(isinstance(clock, str) and re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d', clock)
                       for clock in (wake_time, sleep_time)):
                raise ValueError('wake_time and sleep_time must use HH:MM')
        except (ValueError, TypeError, OverflowError) as exc:
            return {'error': str(exc)}, 400

        now = datetime.now(timezone.utc).isoformat()
        job_id = f'schedule_{uuid.uuid4().hex[:12]}'
        baseline_id = f'telem_{uuid.uuid4().hex[:12]}'
        snapshot = data.get('node_snapshot', {})
        if not isinstance(snapshot, dict):
            return {'error': 'node_snapshot must be an object'}, 400
        try:
            if snapshot.get('node_id') is not None and snapshot['node_id'] != node_id:
                raise ValueError('node_snapshot must identify the selected node')
            for field in ('sensor_name', 'room_name', 'floor_name', 'building_name', 'aircon_type'):
                if snapshot.get(field) is not None and not isinstance(snapshot[field], str):
                    raise ValueError(f'node_snapshot {field} must be a string')
            for field in ('temperature', 'battery', 'rssi'):
                if field in snapshot:
                    snapshot[field] = telemetry_measurement(snapshot, field)
        except (ValueError, TypeError) as exc:
            return {'error': str(exc)}, 400
        conn = get_db_connection()
        try:
            latest = conn.execute('SELECT * FROM telemetry WHERE (node_id=? OR sensor_name=?) AND status != ? ORDER BY created DESC LIMIT 1',
                                  (node_id, node_id, 'schedule')).fetchone()
            baseline = {**(dict(latest) if latest else {}), **snapshot}
            with conn:
                conn.execute('''INSERT INTO telemetry (
                    id, node_id, sensor_name, room_name, floor_name, building_name, aircon_type,
                    temperature, battery, rssi, status, created, updated,
                    event_type, interval_seconds, wake_time, sleep_time
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''', (
                    baseline_id, baseline.get('node_id') or node_id, baseline.get('sensor_name') or node_id,
                    baseline.get('room_name') or 'Unassigned', baseline.get('floor_name') or 'Unassigned',
                    baseline.get('building_name') or 'Unassigned', baseline.get('aircon_type'),
                    baseline.get('temperature'), baseline.get('battery'), baseline.get('rssi'),
                    'schedule', now, now, 'schedule_updated', sleep_seconds, wake_time, sleep_time))
                conn.execute('INSERT INTO schedule_dispatches (id, node_id, ip, interval_seconds, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
                             (job_id, node_id, device_ip, sleep_seconds, 'queued', now, now))
        finally:
            conn.close()
        _schedule_executor.submit(forward_schedule_interval, job_id, node_id, sleep_seconds, device_ip, wake_time, sleep_time)

        return {
            "success": True,
            "node_id": node_id,
            "sleep_seconds": int(sleep_seconds),
            "wake_time": wake_time,
            "sleep_time": sleep_time,
            "queued_at": now,
            "job_id": job_id,
            "telemetry_id": baseline_id,
            "delivery_status": "queued",
            "message": f"Schedule recorded; {sleep_seconds}s interval forwarding queued for node {node_id}"
        }, 202

    def get(self):
        conn = get_db_connection()
        try:
            job = conn.execute('SELECT * FROM schedule_dispatches WHERE id=?', (request.args.get('job_id'),)).fetchone()
            return (dict(job), 200) if job else ({'error': 'Schedule dispatch not found'}, 404)
        finally:
            conn.close()


class WifiScanResource(Resource):
    """Scans and returns live nearby 2.4 GHz Wi-Fi networks via Windows netsh and wlanapi."""
    def get(self):
        if sys.platform != 'win32':
            return {"success": False, "networks": [], "error": "Only supported on Windows"}, 400
        try:
            # Trigger hardware scan if script available
            script_path = os.path.join(os.path.dirname(__file__), '..', 'scripts', 'wlan_scan.ps1')
            if os.path.exists(script_path):
                try:
                    subprocess.run(
                        ["powershell", "-ExecutionPolicy", "Bypass", "-File", script_path],
                        capture_output=True,
                        timeout=3
                    )
                except Exception:
                    pass

            output = subprocess.check_output(
                ["netsh", "wlan", "show", "networks", "mode=bssid"],
                stderr=subprocess.STDOUT,
                text=True,
                encoding='cp437',
                timeout=8
            )
            blocks = re.split(r'^\s*SSID \d+\s*:', output, flags=re.MULTILINE)
            blocks.pop(0)
            networks = []
            for b in blocks:
                lines = [l.strip() for l in b.splitlines()]
                ssid = lines[0] if lines else ''
                if not ssid:
                    continue
                auth = 'WPA2-Personal'
                for l in lines:
                    if l.lower().startswith(('authentication', 'autenticaci')):
                        auth = l.split(':', 1)[1].strip()
                        break
                bssid_blocks = re.split(r'^\s*BSSID \d+\s*:', b, flags=re.MULTILINE)
                bssid_blocks.pop(0)
                best_sig = -1
                best_ch = 6
                has_24 = False
                for bb in bssid_blocks:
                    blines = [x.strip() for x in bb.splitlines()]
                    def get_v(prefix):
                        for x in blines:
                            if x.lower().startswith(prefix.lower()):
                                return x.split(':', 1)[1].strip()
                        return ''
                    sig_str = get_v('signal').replace('%', '')
                    ch_str = get_v('channel')
                    try:
                        sig = int(sig_str)
                    except:
                        sig = 0
                    try:
                        ch = int(ch_str)
                    except:
                        ch = 0
                    if ch <= 14:
                        has_24 = True
                        if sig > best_sig:
                            best_sig = sig
                            best_ch = ch
                if not has_24 or best_sig < 0:
                    continue
                rssi = round(-100 + best_sig * 0.65)
                networks.append({
                    "ssid": ssid,
                    "rssi": rssi,
                    "quality": best_sig,
                    "channel": best_ch,
                    "security": auth,
                    "is24Ghz": True,
                    "isRecommended": False
                })
            networks.sort(key=lambda x: x["quality"], reverse=True)
            if networks:
                networks[0]["isRecommended"] = True
            return {"success": True, "networks": networks}, 200
        except Exception as e:
            return {"success": False, "networks": [], "error": str(e)}, 500


class BleScanResource(Resource):
    """Scans and returns nearby real Bluetooth LE devices using native WinRT BLE advertisement watcher."""
    def get(self):
        devices = []
        scanner_exe = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "ble_scanner.exe")
        if sys.platform == 'win32' and os.path.exists(scanner_exe):
            try:
                out = subprocess.check_output([scanner_exe, "3"], text=True, timeout=6)
                if out.strip():
                    import json
                    raw_list = json.loads(out.strip())
                    for item in raw_list:
                        name = item.get("name", "Unknown device")
                        mac = item.get("mac", "")
                        rssi = item.get("rssi", -60)
                        match = re.search(r'node[-_]?([a-zA-Z0-9]+)', name, re.I)
                        if match:
                            node_id = f"node-{match.group(1).lower()}"
                        elif mac:
                            node_id = f"node-{mac[-5:].replace(':', '').lower()}"
                        else:
                            node_id = "node-1"

                        devices.append({
                            "id": name,
                            "nodeId": node_id,
                            "mac": mac,
                            "rssi": rssi,
                            "status": "Ready to pair",
                            "isHardware": True
                        })
            except Exception as e:
                print(f"[BLE] Native scanner error: {e}")

        # Sort so named / EcoTrack devices appear first, followed by signal strength
        devices.sort(key=lambda d: (
            0 if 'ecotrack' in d['id'].lower() else (1 if 'esp' in d['id'].lower() else (2 if d['id'] != 'Unknown device' else 3)),
            -d['rssi']
        ))

        return {"success": True, "devices": devices}, 200


# Register Endpoints
api.add_resource(HealthResource, '/api/health')
api.add_resource(EnergyPredictionResource, '/api/predict-energy')
api.add_resource(RecordedEnergyPredictionResource, '/api/predict-recorded-energy')
api.add_resource(PredictionFeaturesResource, '/api/prediction-features')
api.add_resource(PredictionMetricsResource, '/api/prediction-metrics')
api.add_resource(TelemetryListResource, '/api/telemetry')
api.add_resource(TelemetryItemResource, '/api/telemetry/<string:item_id>')
api.add_resource(TelemetryTransferResource, '/api/telemetry/transfer')
api.add_resource(TelemetrySyncResource, '/api/telemetry/sync')
api.add_resource(TelemetryHealthResource, '/api/telemetry/health')
api.add_resource(HistoricalResource, '/api/historical')
api.add_resource(SetSleepScheduleResource, '/api/set-sleep')
api.add_resource(WifiScanResource, '/api/wifi/scan')
api.add_resource(BleScanResource, '/api/ble/scan')


# ===== ENTRY POINT =====
if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    debug = os.environ.get('FLASK_DEBUG', 'False').lower() in ('true', '1')

    print(f"[*] EcoTrack Microservice starting on port {port}")
    print(f"[*] SQLite3 Database : {SQLITE_DB_PATH}")
    print(f"[*] ML model         : {EnergyPredictor.MODEL_ID} (research estimates)")
    print(f"[*] Telemetry API    : http://localhost:{port}/api/telemetry")
    print(f"[*] Prediction API   : http://localhost:{port}/api/predict-energy")

    if not debug or os.environ.get('WERKZEUG_RUN_MAIN') == 'true':
        start_telemetry_sync()
        monitoring_service.start_sync()
        history_health.start()
    app.run(host='0.0.0.0', port=port, debug=debug)
