"""Release guard regression checks use tiny disposable artifacts, never live data."""
import json
from pathlib import Path
import tempfile
import unittest
from verify_backend_artifact import MODELS, source_files, write_receipt, verify_receipt


class BackendArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temporary=tempfile.TemporaryDirectory(prefix='ecotrack-artifact-test-')
        self.addCleanup(self.temporary.cleanup)
        self.root=Path(self.temporary.name)
        self.folder=self.root/'frozen'
        for name in ['backend/app.py','packaging/backend.spec','requirements.txt','requirements-build.txt',
                     'scripts/build_backend.py','scripts/verify_backend_artifact.py','scripts/wlan_scan.ps1',
                     'frozen/ecotrack-backend.exe']:
            p=self.root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text('isolated-fixture')
        for model in MODELS:
            for name in ['model.joblib','manifest.json','supported_inputs.json.gz','assumptions.json']:
                for parent in [self.root/'backend/ml',self.folder/'_internal/backend/ml']:
                    p=parent/('control_'+model)/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(model)

    def test_unstamped_legacy_backend_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError,'no build receipt'):
            verify_receipt(self.root,self.folder)

    def test_current_receipt_passes_and_changed_source_is_rejected(self):
        write_receipt(self.root,self.folder)
        verify_receipt(self.root,self.folder)
        (self.root/'backend/app.py').write_text('changed backend')
        with self.assertRaisesRegex(RuntimeError,'stale'):
            verify_receipt(self.root,self.folder)

    def test_changed_executable_or_runtime_dependency_is_rejected(self):
        for name in ['ecotrack-backend.exe','_internal/dependency.dll']:
            with self.subTest(name=name):
                write_receipt(self.root,self.folder)
                p=self.folder/name;p.parent.mkdir(exist_ok=True);p.write_text('changed')
                with self.assertRaisesRegex(RuntimeError,'runtime changed'):
                    verify_receipt(self.root,self.folder)

    def test_missing_model_and_private_runtime_data_are_rejected(self):
        target=self.folder/'_internal/backend/ml/control_xgboost/model.joblib'
        target.unlink()
        with self.assertRaisesRegex(RuntimeError,'Frozen model artifact missing'):
            write_receipt(self.root,self.folder)
        target.write_text('isolated model')
        (self.folder/'private.db').write_text('isolated fixture')
        with self.assertRaisesRegex(RuntimeError,'Private runtime data'):
            write_receipt(self.root,self.folder)

    def test_edits_during_build_do_not_get_a_valid_receipt(self):
        expected=source_files(self.root)
        (self.root/'backend/app.py').write_text('newer source')
        with self.assertRaisesRegex(RuntimeError,'changed during the build'):
            write_receipt(self.root,self.folder,expected)

    def test_every_release_entrypoint_enforces_preparation(self):
        root=Path(__file__).resolve().parents[1]
        config=json.loads((root/'package.json').read_text())
        for name in ['build','pack','dist']:
            self.assertIn('package:prepare',config['scripts'][name])
        self.assertEqual(config['build']['beforePack'],'./scripts/prepare-package.cjs')

    def test_declared_dependencies_match_the_trained_models(self):
        root=Path(__file__).resolve().parents[1]
        requirements={line.split('==')[0]:line.split('==')[1] for line in
                      (root/'requirements.txt').read_text().splitlines() if '==' in line}
        self.assertIn('waitress',requirements)
        self.assertIn('PyInstaller==',(root/'requirements-build.txt').read_text())
        for model in MODELS:
            manifest=json.loads((root/'backend/ml'/('control_'+model)/'manifest.json').read_text())
            for package,version in manifest['versions'].items():
                self.assertEqual(requirements[package],version)


if __name__=='__main__':
    unittest.main(verbosity=2)
