import hashlib
import io
import json
from pathlib import Path
import runpy
import unittest
import zipfile

check = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/verify-android-13023.py'))


class CatalogTest(unittest.TestCase):
    def verify(self, mutation=None):
        stream = io.BytesIO()
        entries = {}
        for kind, key, count in [('plugins', 'plugins', 5), ('mcp', 'servers', 15), ('skills', 'skills', 3)]:
            rows = [{'id': 'entry-' + str(i)} for i in range(count)]
            if kind == 'skills':
                for row in rows:
                    row['files'] = {}
                    for name in ['skill.json', 'SKILL.md']:
                        content = (row['id'] + name).encode()
                        entries['packs/' + row['id'] + '/' + name] = content
                        row['files'][name] = dict(bytes=len(content), sha256=hashlib.sha256(content).hexdigest())
            entries[kind + '.json'] = json.dumps({key: rows})
        if mutation:
            mutation(entries)
        with zipfile.ZipFile(stream, 'w') as z:
            for name, value in entries.items():
                z.writestr('assets/extension-catalog/' + name, value)
        with zipfile.ZipFile(stream) as z:
            return check['catalog'](z)

    def test_expected_counts(self):
        self.assertEqual(self.verify(), dict(plugins=5, skills=3, mcp=15))

    def test_missing_extra_corrupt_and_duplicate(self):
        for mutate in [lambda d: d.pop('packs/entry-0/skill.json'),
                       lambda d: d.update({'packs/entry-1/other.txt': 'not in index'}),
                       lambda d: d.update({'packs/entry-2/SKILL.md': 'entry-3SKILL.md'}),
                       lambda d: d.update({'plugins.json': d['plugins.json'].replace('entry-0', 'entry-1')})]:
            with self.assertRaises((KeyError, ValueError)):
                self.verify(mutate)


if __name__ == '__main__':
    unittest.main()
