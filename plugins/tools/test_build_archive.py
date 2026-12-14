import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]
BUILDER = ROOT / 'plugins/tools/build-archive.py'


class ArchiveTest(unittest.TestCase):
    def build(self, plugin, directory):
        subprocess.run(
            ['python3', str(BUILDER)], check=True, capture_output=True,
            env={**os.environ, 'PLUGIN': plugin, 'PLUGIN_OUTPUT': directory, 'PLUGIN_REMOTE_ORIGIN': ''},
        )
        return Path(directory) / ('panel.zip' if plugin == 'issue-panel' else f'{plugin}.zip')

    def test_issue_panel_archive_matches_reproducible_build_and_contains_mit_license(self):
        checked_in = ROOT / 'examples/plugins/issue-panel/panel.zip'
        with ZipFile(checked_in) as archive:
            self.assertEqual(archive.read('LICENSE.txt'), (ROOT / 'examples/LICENSE').read_bytes())
        with tempfile.TemporaryDirectory() as output:
            built = self.build('issue-panel', output)
            self.assertEqual(checked_in.read_bytes(), built.read_bytes())

    def test_plugin_archive_includes_licenses_and_dependency_notices(self):
        with tempfile.TemporaryDirectory() as output:
            built = self.build('make', output)
            with ZipFile(built) as archive:
                self.assertEqual(archive.read('LICENSE.txt'), (ROOT / 'LICENSE').read_bytes())
                self.assertEqual(archive.read('LICENSE-MIT.txt'), (ROOT / 'examples/LICENSE').read_bytes())
                self.assertIn(b'Third-party notices', archive.read('THIRD-PARTY-NOTICES.txt'))
                self.assertIn('manifest.json', archive.namelist())
            previous = built.read_bytes()
            self.assertEqual(previous, self.build('make', output).read_bytes())

    def test_loom_archive_has_only_the_remote_manifest_and_licenses(self):
        with tempfile.TemporaryDirectory() as output:
            built = self.build('loom', output)
            with ZipFile(built) as archive:
                self.assertEqual(
                    set(archive.namelist()),
                    {'manifest.json', 'LICENSE.txt', 'LICENSE-MIT.txt', 'THIRD-PARTY-NOTICES.txt'},
                )
