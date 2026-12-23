import hashlib
import io
import json
import runpy
import unittest
import zipfile
from pathlib import Path

checks = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/verify-android-13022.py'))


class CandidateTest(unittest.TestCase):
    def test_android_identity(self):
        info = "package: name='com.whaleonebot' versionCode='13022' versionName='1.3.22'\napplication-debuggable\n"
        sig = ('Verified using v3 scheme (APK Signature Scheme v3): true\nNumber of signers: 1\n'
               'Signer #1 certificate SHA-256 digest: ' + checks['CERT_SHA'])
        check = checks['check_android']
        check(info, sig)
        for old, new in [('13022','13021'), ('1.3.22','1.3.23'), ('whaleonebot','whaleonebot.beta'), ('debuggable','other')]:
            with self.assertRaises(ValueError):
                check(info.replace(old,new),sig)
        for old, new in [('true','false'),('signers: 1','signers: 2'),(checks['CERT_SHA'],'0'*64)]:
            with self.assertRaises(ValueError):
                check(info,sig.replace(old,new))

    def test_manifest_integrity(self):
        def check(names):
            data = io.BytesIO()
            with zipfile.ZipFile(data,'w') as z:
                z.writestr('manifest.json',json.dumps(dict(id='core',kind='core',abi=1,version='unit',
                           files={'file':hashlib.sha256(b'original').hexdigest()})))
                for name, value in names.items():
                    z.writestr('payload/'+name,value)
            with zipfile.ZipFile(data) as z:
                return checks['check_payload'](z,'unit',1)
        self.assertEqual(check({'file':'original'}),1)
        for names in [{}, {'file':'changed'}, {'other':'original'}, {'file':'original','extra':'extra'}]:
            with self.assertRaises(ValueError):
                check(names)


if __name__ == '__main__':
    unittest.main()
