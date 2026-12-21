import hashlib
import os
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import video_source as source


@unittest.skipIf(os.name == "nt", "local cache requires pinned directory descriptors")
class VideoSourceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.accounts = self.root / "xwechat_files"
        self.account = self.accounts / "wxid_fixture_2_a1b2"
        self.ts = 1796123400
        self.month = source.datetime.fromtimestamp(self.ts).strftime("%Y-%m")
        self.data = b"\x00\x00\x00\x18ftypisom" + bytes(range(60))
        self.digest = hashlib.md5(self.data).hexdigest()
        self.settings = self.root / 'settings.json'
        self.settings.write_text(json.dumps({'dbRoot': str(self.account)}))
        self.addCleanup(patch.stopall)
        patch.object(source, "_SETTINGS", self.settings).start()
        self.folder = self.account / "msg" / "video" / self.month
        self.folder.mkdir(parents=True)
        self.path = self.folder / ('1'*32 + '.mp4')
        self.path.write_bytes(self.data)
        self.row = {'createTime': self.ts, 'type': '视频', 'contentData': {
            'type': 'video', 'newMd5': self.digest, 'duration': 4, 'byteLength': len(self.data)}}

    def read(self, kind='video', account='wxid_fixture_2'):
        return source.read_video_source(self.row, kind, self.ts * 1000, account_id=account)

    def fails(self, code=None, **kwargs):
        with self.assertRaises(source.VideoSourceError) as caught:
            self.read(**kwargs)
        if code:
            self.assertEqual(caught.exception.code, code)

    def test_scoped_content_digest_overrides_filename_and_checks_account(self):
        self.assertEqual(self.read(), self.data)
        self.fails('video_account_unverified', account=None)
        self.fails('video_account_unverified', account='wxid_fixture_3')
        self.settings.write_text(json.dumps({'dbRoot': str(self.accounts)}))
        self.assertEqual(self.read(), self.data)
        (self.accounts/'wxid_fixture_2_c3d4').mkdir()
        self.fails('video_account_unverified')

    def test_missing_metadata_wrong_digest_or_month_never_serves_a_near_match(self):
        self.path.rename(self.folder / (self.digest + '.mp4'))
        (self.folder / (self.digest + '.mp4')).write_bytes(self.data[:-1] + b'X')
        self.fails('video_source_missing')
        del self.row['contentData']['newMd5']
        self.fails('video_source_unverified')
        self.row['contentData']['newMd5'] = self.digest
        self.row['createTime'] -= 3
        self.fails('video_source_unverified')

    def test_file_and_directory_symlinks_are_rejected(self):
        outside = self.root/'elsewhere.mp4'
        self.path.rename(outside)
        self.path.symlink_to(outside)
        self.fails('video_source_missing')
        self.path.unlink()
        other = self.root/'outside-month'
        self.folder.rename(other)
        (other/self.path.name).write_bytes(self.data)
        self.folder.symlink_to(other, target_is_directory=True)
        self.fails()
        self.assertEqual(outside.read_bytes(), self.data)

    def test_verified_attachment_and_unverified_or_unsafe_filename(self):
        self.row.update(type='文件', contentData={'type':'share', 'typeVal':'6', 'title':'例子.MOV',
            'fileMd5':self.digest.upper(), 'byteLength':len(self.data)})
        files = self.account/'msg'/'file'/self.month
        files.mkdir(parents=True)
        (files / '例子(2).MOV').write_bytes(self.data)
        self.assertEqual(self.read(kind='file'), self.data)
        # Some TraceMemo file views classify 74 alongside 6. Other shares cannot request files.
        self.row['contentData']['typeVal'] = '74'
        self.assertEqual(self.read(kind='file'), self.data)
        self.row['contentData']['typeVal'] = '5'
        self.fails('video_source_unverified', kind='file')
        self.row['contentData']['typeVal'] = '6'
        self.row['contentData']['title'] = '../例子.MOV'
        self.fails('video_source_unverified', kind='file')
        self.row['contentData']['title'] = '例子.MOV'
        del self.row['contentData']['fileMd5']
        self.fails('video_source_unverified', kind='file')

    def test_excess_size_and_nonmovie_are_rejected(self):
        self.row['contentData']['byteLength'] = source.MAX_VIDEO_BYTES + 1
        self.fails('video_too_large')
        self.data = b'not a movie' * 4
        self.row['contentData'].update(byteLength=len(self.data), newMd5=hashlib.md5(self.data).hexdigest())
        self.path.write_bytes(self.data)
        self.fails('video_format_unsupported')


if __name__ == "__main__":
    unittest.main()
