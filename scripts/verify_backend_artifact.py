"""Fail closed on stale frozen code, changed runtime files or missing model support."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
MODELS = ('extra_trees', 'random_forest', 'xgboost')
RECEIPT = 'backend-build.json'


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def source_files(root):
    paths = {p for p in (root / 'backend').rglob('*.py') if '__pycache__' not in p.parts}
    paths.update(root / name for name in ('packaging/backend.spec', 'requirements.txt',
        'requirements-build.txt', 'scripts/build_backend.py', 'scripts/verify_backend_artifact.py',
        'scripts/wlan_scan.ps1'))
    scanner = root / 'scripts/ble_scanner.exe'
    if scanner.is_file():
        paths.add(scanner)
    for model in MODELS:
        folder = root / 'backend/ml' / ('control_' + model)
        for name in ('model.joblib', 'manifest.json', 'supported_inputs.json.gz', 'assumptions.json'):
            if not (folder / name).is_file():
                raise RuntimeError(f'Missing source model artifact: {model}/{name}')
        paths.update(p for p in folder.iterdir() if p.is_file())
    return {p.relative_to(root).as_posix(): digest(p) for p in sorted(paths)}


def runtime_files(folder):
    paths = [p for p in folder.rglob('*') if p.is_file() and p.name != RECEIPT]
    if not (folder / 'ecotrack-backend.exe').is_file():
        raise RuntimeError('Frozen backend is missing. Run npm run backend:build.')
    for model in MODELS:
        for name in ('model.joblib', 'manifest.json', 'supported_inputs.json.gz', 'assumptions.json'):
            if not (folder / '_internal/backend/ml' / ('control_' + model) / name).is_file():
                raise RuntimeError(f'Frozen model artifact missing: {model}/{name}. Run npm run backend:build.')
    for p in paths:
        if p.name.startswith('.env') or p.suffix.lower() in ('.db', '.sqlite', '.sqlite3', '.key'):
            raise RuntimeError('Private runtime data must not be included in the frozen backend.')
    return {p.relative_to(folder).as_posix(): digest(p) for p in sorted(paths)}


def write_receipt(root, folder, expected_source=None):
    source = source_files(root)
    if expected_source is not None and source != expected_source:
        raise RuntimeError('Backend inputs changed during the build. Rebuild after editing is complete.')
    receipt = {'schema': 1, 'source_files': source, 'runtime_files': runtime_files(folder)}
    (folder / RECEIPT).write_text(json.dumps(receipt, indent=2), encoding='utf-8')


def verify_receipt(root, folder):
    path = folder / RECEIPT
    if not path.is_file():
        raise RuntimeError('Frozen backend has no build receipt. Run npm run backend:build before packaging.')
    receipt = json.loads(path.read_text(encoding='utf-8'))
    if receipt.get('schema') != 1 or receipt.get('source_files') != source_files(root):
        raise RuntimeError('Frozen backend is stale: source/model/build inputs changed. Run npm run backend:build.')
    if receipt.get('runtime_files') != runtime_files(folder):
        raise RuntimeError('Frozen backend runtime changed or is incomplete. Run npm run backend:build.')
    return receipt


def smoke_models(root, folder):
    # The executable gets a new DB, no configured cloud project and no sync workers.
    # All HTTP calls below are loopback reads or read-only prediction requests.
    with tempfile.TemporaryDirectory(prefix='ecotrack-release-backend-') as temporary:
        data = Path(temporary)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        env = {k: v for k, v in os.environ.items() if not k.startswith(
            ('SUPABASE_', 'EXPO_PUBLIC_', 'PYTHON', 'ECOTRACK_', 'BACKEND_'))}
        env.update(PORT=str(port), ECOTRACK_SQLITE_DB_PATH=str(data / 'telemetry.db'),
            ECOTRACK_TELEMETRY_SYNC='0', ECOTRACK_MONITOR_SYNC='0', ECOTRACK_BACKUP_ENABLED='0',
            SUPABASE_URL='https://isolated-release.invalid', SUPABASE_KEY='', SUPABASE_ANON_KEY='',
            SUPABASE_SERVICE_ROLE_KEY='', FLASK_DEBUG='0', PYTHONUTF8='1',
            PATH=os.path.join(os.environ.get('SystemRoot', 'C:/Windows'), 'System32'))
        base = 'http://127.0.0.1:' + str(port)

        def call(endpoint, payload=None):
            request = urllib.request.Request(base + endpoint,
                data=json.dumps(payload).encode() if payload is not None else None,
                headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(request, timeout=20) as response:
                return json.load(response)

        with (data / 'backend.log').open('wb') as log:
            child = subprocess.Popen([str(folder / 'ecotrack-backend.exe')], cwd=data, env=env,
                stdout=log, stderr=subprocess.STDOUT, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            try:
                deadline, health = time.monotonic() + 90, None
                while time.monotonic() < deadline:
                    if child.poll() is not None:
                        raise RuntimeError('Frozen backend exited before readiness.')
                    try:
                        health = call('/api/health')
                        break
                    except (OSError, TimeoutError):
                        time.sleep(.2)
                if not health or set(health.get('models_available', [])) != set(MODELS):
                    raise RuntimeError('The frozen backend does not advertise all three required models.')
                import sys
                sys.path.insert(0, str(root))
                from backend.energy_prediction import EnergyPredictor
                rows = []
                settings = {'temp': 24, 'fan': 'auto', 'mode': 'cool', 'swing': True}
                for model in MODELS:
                    prediction = call('/api/predict-recorded-energy', {'model': model, 'settings': settings})
                    expected = EnergyPredictor(root / 'backend/ml' / ('control_' + model), model).predict_recorded(
                        {'model': model, 'settings': settings})
                    history = call('/api/monitoring/energy-model?model=' + model)
                    empty = call('/api/monitoring/energy?from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z&model=' + model)
                    if (prediction.get('model') != model or not math.isfinite(prediction.get('kwh', math.nan))
                            or not math.isclose(prediction['kwh'], expected['kwh'], abs_tol=1e-12, rel_tol=1e-12)
                            or history.get('model') != model or history.get('loaded') is not True
                            or empty.get('model') != model or empty.get('energy_kwh') is not None):
                        raise RuntimeError(f'Frozen prediction or historical dispatch failed for {model}.')
                    rows.append({'model': model, 'prediction_matches_source': True,
                        'historical_model_ready': True, 'empty_history_stays_unavailable': True})
                return rows
            except urllib.error.HTTPError as error:
                raise RuntimeError(f'Frozen model API returned HTTP {error.code}; packaging is blocked.') from None
            finally:
                child.terminate()
                try:
                    child.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--smoke', action='store_true')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    folder = ROOT / 'artifacts/packaging/backend/ecotrack-backend'
    verify_receipt(ROOT, folder)
    result = {'status': 'PASS', 'source_and_runtime_match': True}
    if args.smoke:
        result['models'] = smoke_models(ROOT, folder)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(json.dumps(result))


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, ValueError, OSError) as error:
        raise SystemExit(str(error)) from None
