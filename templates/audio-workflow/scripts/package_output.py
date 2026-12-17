"""Pack an explicit deliverable allow-list, then verify CRC, file hashes and REAPER references."""
from audio_io import *
import sys,zipfile
from verify_output import verify


def pack(root,archive,folder):
    check(folder not in ('.','..') and folder and not re.search(r'[/:\\\x00-\x1F]',folder),'压缩包根目录名称无效')
    check(not archive.resolve().is_relative_to(root),'ZIP 应放在工程外')
    m=read(local(root,'output-manifest.json'))
    quality=verify(root)
    check(quality==read(local(root,'quality.json')),'请先刷新 quality.json')
    files={'quality.json','output-manifest.json','声音点位与工程说明.md',*m['stems'].values()}
    files.update(m[k] for k in ('master','preview','sourceVideo','project','rawProject','review','csv','score','solo') if m[k])
    files.update(r[k] for r in m['rows'] for k in ('raw','processed'))
    names={folder+'/'+f:local(root,f) for f in sorted(files)}
    archive.parent.mkdir(exist_ok=True,parents=True)
    with zipfile.ZipFile(archive,'x',zipfile.ZIP_DEFLATED,compresslevel=4) as z:
        for name,f in names.items():z.write(f,name)
    with zipfile.ZipFile(archive) as z:
        check(z.testzip() is None and set(z.namelist())==names.keys(),'ZIP CRC 或文件清单错误')
        for name,f in names.items():
            with z.open(name) as fp:
                h=hashlib.sha256()
                for block in iter(lambda:fp.read(2**20),b''):h.update(block)
                check(h.hexdigest()==sha(f),'ZIP 文件内容不匹配 '+name)
            if f.suffix.lower()=='.rpp':
                for rel in re.findall(r'^\s*FILE "(.*?)"',z.read(name).decode('utf8'),re.M):check(folder+'/'+rel in names,'工程缺少 '+rel)
    print('ZIP 完整性通过',len(names),'个文件，SHA256',sha(archive))

if __name__=='__main__':
    root=Path(sys.argv[1]).resolve();pack(root,Path(sys.argv[2]),sys.argv[3] if len(sys.argv)>3 else root.name)
