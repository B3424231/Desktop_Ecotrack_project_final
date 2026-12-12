"""Freeze the verified project Python environment without copying local data/secrets."""
import hashlib
import importlib.metadata
import json
from pathlib import Path
import shutil
import subprocess
import sys
from verify_backend_artifact import source_files, write_receipt, smoke_models, RECEIPT

ROOT = Path(__file__).resolve().parents[1]
MODEL = ROOT / 'backend/ml/control_extra_trees'
OUTPUT = ROOT / 'artifacts/packaging/backend'
WORK = ROOT / 'artifacts/packaging/backend-work'


def main():
    expected_source = source_files(ROOT)
    receipt = OUTPUT / 'ecotrack-backend' / RECEIPT
    if receipt.exists():
        receipt.unlink()
    for model in ('extra_trees', 'random_forest', 'xgboost'):
        directory = ROOT / 'backend' / 'ml' / ('control_' + model)
        manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
        for package, version in manifest['versions'].items():
            actual = importlib.metadata.version(package)
            if actual != version:
                raise RuntimeError(f'{package} is {actual}; the model requires {version}.')
        for name, expected in manifest['artifacts'].items():
            if hashlib.sha256((directory / name).read_bytes()).hexdigest() != expected:
                raise RuntimeError(f'Model integrity verification failed for {model}/{name}.')
    assert OUTPUT.resolve().is_relative_to(ROOT) and WORK.resolve().is_relative_to(ROOT)
    subprocess.run([sys.executable, '-m', 'PyInstaller', '--noconfirm',
        '--distpath', str(OUTPUT), '--workpath', str(WORK),
        str(ROOT / 'packaging/backend.spec')], cwd=ROOT, check=True)
    executable = OUTPUT / 'ecotrack-backend/ecotrack-backend.exe'
    if not executable.is_file():
        raise RuntimeError('PyInstaller did not produce the backend executable.')
    # Windows invokes this plain PowerShell resource, rather than importing it.
    scanner = ROOT / 'scripts/wlan_scan.ps1'
    if scanner.is_file():
        target = executable.parent / '_internal/scripts/wlan_scan.ps1'
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(scanner, target)
    private = [p for p in executable.parent.rglob('*') if p.is_file() and
               (p.name.startswith('.env') or p.name.endswith(('.db', '.key')))]
    if private:
        raise RuntimeError('A private runtime file was unexpectedly collected.')
    write_receipt(ROOT, executable.parent, expected_source)
    try:
        models = smoke_models(ROOT, executable.parent)
    except Exception:
        receipt.unlink(missing_ok=True)
        raise
    print('Verified frozen models:', ', '.join(row['model'] for row in models))
    print('Verified backend runtime:', executable)


if __name__ == '__main__':
    main()
