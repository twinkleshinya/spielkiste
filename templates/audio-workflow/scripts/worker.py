"""Local worker. Inputs are staged by the host, never supplied as code by the client."""
import sys
from collections import defaultdict
from audio_io import *
from video import inspect
from manifest_meter import manifest
from validate_score import source_wave, cut, prepare
from deliver import timeline
from review import write_review
from verify_output import verify
from package_output import pack


def candidates(w):
    job=read(w/'candidates.json')
    strict=job['policy']=='strict'
    roots=[Path(p).resolve() for p in job['roots']]
    items=defaultdict(list)
    for item in job['items']:
        items[item['file']].append(item)
    result={}
    for name,entries in items.items():
        try:
            file=Path(name).resolve(strict=True)
            check(any(file.is_relative_to(r) for r in roots),'文件超出所选素材库')
            source,meta,converted=source_wave(file,w,strict)
            x,master=wav(source,strict)
            digest=sha(file)
            for entry in entries:
                try:
                    edit,stats=cut(entry,x,job['video'],strict)
                    result[entry['key']]=dict(edit,**stats,sha256=digest,converted=converted)
                except ValueError as err:
                    result[entry['key']]={'error':str(err)}
            del x
        except (ValueError,RuntimeError,OSError,subprocess.CalledProcessError) as err:
            for entry in entries:result[entry['key']]={'error':str(err)}
    save(w/'measured.json',result)


def main():
    for stream in (sys.stdout,sys.stderr):
        if stream:stream.reconfigure(encoding='utf-8')
    action=sys.argv[1]
    if action=='version':
        print('spielkiste-audio-workflow 1.0.0',np.__version__,sf.__version__)
        return
    w=Path(sys.argv[2]).resolve()
    dest=w/'delivery'
    if action=='inspect':save(w/'video.json',inspect(Path(sys.argv[3])))
    elif action=='manifest':manifest(w)
    elif action=='measure':candidates(w)
    elif action=='resolve':prepare(w)
    elif action=='projects':
        dest.mkdir()
        m=timeline(w,dest)
        write_review(dest,m)
    elif action=='native':
        sys.argv=[sys.argv[0],str(w)]
        import native_check
    elif action=='verify':
        native=w/'native.json'
        save(dest/'quality.json',verify(dest,native if native.is_file() else None))
    elif action=='archive':pack(dest,w/'delivery.zip',read(w/'selection.json')['config']['name'])
    else:raise ValueError('未知工作流阶段')


if __name__=='__main__':main()
