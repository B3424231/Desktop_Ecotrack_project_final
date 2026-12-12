# PyInstaller one-folder runtime. No .env, SQLite, cache or user files are collected.
from pathlib import Path
from PyInstaller.utils.hooks import copy_metadata, collect_dynamic_libs, collect_data_files

root = Path(SPECPATH).parent
datas = []
# XGBoost reads this file when importing its native-library bridge.
datas += collect_data_files('xgboost', includes=['VERSION'])
for model_name in ('extra_trees', 'random_forest', 'xgboost'):
    folder = root / 'backend' / 'ml' / ('control_' + model_name)
    for name in ('model.joblib', 'manifest.json', 'supported_inputs.json.gz', 'assumptions.json', 'SOURCE.md'):
        if name != 'SOURCE.md' or (folder / name).is_file():
            datas.append((str(folder / name), 'backend/ml/control_' + model_name))
if (root / 'scripts' / 'ble_scanner.exe').is_file():
    datas.append((str(root / 'scripts' / 'ble_scanner.exe'), 'scripts'))
for name in ('scikit-learn', 'joblib', 'numpy', 'scipy', 'pandas', 'flask', 'waitress', 'threadpoolctl', 'xgboost'):
    datas += copy_metadata(name)

a = Analysis([str(root / 'backend' / 'packaged_entry.py')], pathex=[str(root)],
    binaries=collect_dynamic_libs('xgboost'), datas=datas,
    hiddenimports=['sklearn.pipeline', 'sklearn.compose._column_transformer',
        'sklearn.ensemble._forest', 'sklearn.tree._tree', 'sklearn.tree._classes',
        'sklearn.preprocessing._encoders', 'xgboost'],
    hookspath=[], runtime_hooks=[],
    excludes=['matplotlib', 'plotly', 'tkinter', 'IPython', 'notebook',
        'pytest', 'sphinx', 'torch', 'tensorflow'],
    noarchive=False, optimize=0)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='ecotrack-backend',
    debug=False, bootloader_ignore_signals=False, strip=False, upx=False,
    console=True, disable_windowed_traceback=False)
coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name='ecotrack-backend')
