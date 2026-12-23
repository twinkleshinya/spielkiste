from pathlib import Path
import json, os, subprocess, hashlib, re
import numpy as np
import soundfile as sf

RATE=48000
FF=os.environ.get('FFMPEG_PATH') or 'ffmpeg'
PROBE=os.environ.get('FFPROBE_PATH') or 'ffprobe'

def check(cond, msg):
    if not cond:
        raise ValueError(msg)

def read(f):
    return json.loads(Path(f).read_text('utf-8-sig'))

def save(f, value):
    Path(f).write_text(json.dumps(value,indent=2,ensure_ascii=False,allow_nan=False)+'\n','utf8')

def sha(f):
    h=hashlib.sha256()
    with Path(f).open('rb') as s:
        for b in iter(lambda:s.read(2**20),b''): h.update(b)
    return h.hexdigest()

def cmd(args):
    return subprocess.check_output([str(a) for a in args],creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))

def probe(f):
    return json.loads(cmd([PROBE,'-v','error','-show_streams','-show_format','-of','json',f]))

def local(root, rel):
    check(isinstance(rel,str) and rel and not Path(rel).is_absolute() and not re.search(r'(^|[/\\])\.\.([/\\]|$)|:|^[/\\]',rel),'需要工程内相对路径 '+str(rel))
    f=(root/rel).resolve()
    check(f.is_relative_to(root.resolve()) and f.is_file(),'媒体丢失或越界 '+rel)
    return f

def stereo(x, strict=True):
    check(x.ndim==2 and x.shape[1]==2 and len(x)>0,'要求双声道')
    check(np.isfinite(x).all(),'音频包含无效数值')
    peaks=np.max(np.abs(x),axis=0)
    check(min(peaks)>1e-7,'静音或单边无信号')
    delta=float(np.linalg.norm(x[:,0]-x[:,1])/max(np.linalg.norm(x),1e-12))
    check(not strict or delta>1e-5,'双单声道或左右差异过小')
    return {'frames':len(x),'peak':float(max(peaks)),'stereoDelta':round(delta,9)}

def wav(f,strict=True):
    x,sr=sf.read(f,always_2d=True)
    check(sr==RATE,'采样率错误 '+str(f))
    return x,stereo(x,strict)

