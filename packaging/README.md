# Windows backend and release checks

Use the existing project virtual environment. The bundled models were saved with
Python 3.14.7; their manifests record the required model-library versions.
`requirements.txt` pins the verified runtime versions, including Waitress.
`requirements-build.txt` adds the verified PyInstaller version. Do not overwrite
an existing `.env`, virtual environment or user database to prepare a release.

For a clean build environment, install the declared dependencies:

```powershell
venv\Scripts\python.exe -m pip install -r requirements-build.txt
```

After reviewing and testing source changes, rebuild and verify the backend:

```powershell
npm run backend:build
npm run backend:verify
```

The build validates model checksums/library versions, freezes all three models,
records source and runtime hashes, and starts the executable against disposable
SQLite with cloud synchronization disabled. Verification compares all three
frozen predictions with their source models and exercises historical dispatch.
Source, model, build-input or runtime changes invalidate the receipt. Rebuild
after any such change; do not manually edit or copy an old receipt.

When installer creation is authorized, use `npm run pack` or `npm run dist`.
All release scripts and Electron builder's `beforePack` hook reject a missing,
stale or incomplete backend and run the isolated frozen-model check before
including the public cloud configuration. Private credentials and SQLite data
must remain outside the installer.

For the Group 03 Windows MSI, run the same verified backend preparation and
select the MSI target:

```powershell
npm run package:prepare
npx electron-builder --win msi --x64 --publish never
```

A clean per-user MSI installation passed startup, renderer login and local
backend checks on Windows 10. The NSIS setup failed in its System.dll plugin
on that host, so the submission distributes the MSI target.

A successful backend check does not verify installation, upgrade, real cloud
permissions or physical AC/Bluetooth/Wi-Fi/IR behavior. Run the appropriate
fresh-profile installer and hardware checks separately.
