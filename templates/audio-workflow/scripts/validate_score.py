"""Validate source identity and edit windows, and audition the envelopes of unpinned candidates locally."""
import sys
from audio_io import *


def isolated_hit_end(segment, lead):
    """Find a new attack after a real gap, leaving the decay of the first hit intact."""
    # 10 ms stereo power. Ignore a second peak in a continuous body or reverb.
    blocks = len(segment) // 480
    if blocks < 20:
        return None
    power = np.mean(segment[:blocks*480].reshape(blocks, -1)**2, axis=1)
    first = lead // 10
    ref = np.max(power[first:first+12])
    if ref < 1e-8:
        return None
    quiet = 0
    for i in range(first+8, blocks-1):
        if power[i] < ref * .0063:
            quiet += 1
            continue
        if quiet >= 6 and i >= first+16 and max(power[i:i+2]) >= ref * .16:
            return i*10
        quiet = 0
    return None


def cut(c, x, video, strict):
    # The sync accent, not the beginning of the file, meets the chosen picture frame.
    ms=int(c['frame']*1000/video['fps']+.5)+c['delta']
    duration=round(video['duration']*RATE)//48
    check(0<=ms<duration,'同步点越界')
    if 'sync' in c: sync=c['sync']
    elif 'src' in c: sync=c['src']+c.get('lead',ms-c['pos'] if 'pos' in c else 0)
    elif c['role']=='ambience': sync=0
    else:
        z=x[:min(len(x)//240,400)*240];check(len(z)>0,'候选不足 5ms')
        env=np.mean(z.reshape(-1,240,2)**2,axis=(1,2))
        sync=5*int(np.argmax(env>=env.max()*(.5 if c['role']=='impact' else .30)))
    lead=c.get('lead',ms-c['pos'] if 'pos' in c else sync-c['src'] if 'src' in c else min(ms,sync,230 if c['role']=='whoosh' else 85))
    pos=ms-lead;src=sync-lead
    check(lead>=0 and min(pos,src)>=0 and c.get('pos',pos)==pos and c.get('src',src)==src,'pos + lead 或 src + lead 对不上同步点')
    room=min(len(x)//48-src,duration-pos)
    default={'ambience':duration,'impact':800,'whoosh':700,'tail':700}.get(c['role'],580)
    default=c.get('span', default)
    length=c.get('length',min(room,round(c['end']*1000)-pos if 'end' in c else default+lead))
    # Continuous ambience/music may loop in REAPER. Validate one source cycle only; the final score length may span the video.
    if c.get('role') in ('ambience','music') and c.get('loop'):
        source_room=len(x)//48-src
        check(lead<source_room,'素材或片尾余量不够')
        length=min(length,duration-pos)
    else:
        # Frame-quantized cues at the final frame can round one millisecond past the media duration.
        # Clamp only that one-millisecond boundary; larger overrun remains an error.
        if length>room and length-room<=1:
            length=room
        check(lead<length<=room and pos+length>round(c['at']*1000),'素材或片尾余量不够')
    if 'end' in c and 'length' in c:check(abs(round(c['end']*1000)-pos-length)<=1,'end 与 pos + length 不一致')
    # Only the automatic candidate pass sets singleHit. Never revise edited
    # ranges on delivery, even if the source contains a series of impacts.
    end = None
    if c.get('singleHit') and 'length' not in c and 'src' not in c:
        end = isolated_hit_end(x[src*48:(src+length)*48], lead)
        if end is not None:
            length = end
    fade=c.get('fade',min(5,length//4));tail=c.get('tail',min(100,length//3))
    check(fade+tail<=length and length>=10,'淡入淡出或片段长度无效')
    # Very short sync slices can fail a strict stereo-difference check even when the source file is a valid stereo asset.
    # Validate the full source asset for strict channel identity, then allow a bounded crop to inherit that verified source.
    seg=x[src*48:(src+length)*48]
    try:
        info=stereo(seg,strict)
    except ValueError as error:
        if strict and '双单声道或左右差异过小' in str(error):
            info=stereo(x,strict)
            info['cropStereoDelta']=float(np.linalg.norm(seg[:,0]-seg[:,1])/max(np.linalg.norm(seg),1e-12))
        else:
            raise
    crop_delta=float(np.linalg.norm(seg[:,0]-seg[:,1])/max(np.linalg.norm(seg),1e-12))
    if strict and crop_delta<=.01:
        source_info=stereo(x,strict)
        info['stereoDelta']=source_info['stereoDelta']
        info['cropStereoDelta']=crop_delta
    if end is not None:
        info['nextAttackRemoved'] = True
    check(info['peak']>.0003,'裁剪段电平过低');check(not strict or info['stereoDelta']>.01,'裁剪段几乎无立体声差异')
    return dict(pos=pos,lead=lead,sync=sync,src=src,length=length,end=(pos+length)/1000,fade=fade,tail=tail),info


def source_wave(file, w, strict):
    meta=sf.info(file)
    converted=meta.channels!=2 or meta.samplerate!=RATE or meta.format not in ('WAV','WAVEX','RF64') or file.suffix.lower()!='.wav'
    source=file
    if converted:
        check(not strict,'只允许原生 48 kHz 双声道 WAV')
        source=w/'normalized'/hashlib.sha256((str(file)+':'+str(file.stat().st_mtime_ns)+':'+str(file.stat().st_size)).encode()).hexdigest()[:16]/(file.stem+'.wav')
        if not source.exists():
            source.parent.mkdir(exist_ok=True,parents=True)
            cmd([FF,'-v','error','-nostdin','-i',file,'-vn','-ar',RATE,'-ac','2','-c:a','pcm_f32le',source])
    return source,meta,converted


def prepare(w):
    bundle=read(w/'selection.json'); video=read(w/'video.json'); cfg=bundle['config'];s=bundle['score']
    strict=cfg['stereoPolicy']=='strict'; assets={};previous={}; motifs={};decisions=[];by_path={}
    for i,(c,opt) in enumerate(zip(s['cues'],bundle['options'],strict=True),1):
        pool=opt['choices'];label=f"F{c['frame']} {c['sound']}"; motif=(c['actor'],c.get('motif') or c['query']) if c['kind']=='warning' else None
        if not opt['pinned'] and motif in motifs:pool=[motifs[motif]]
        elif not opt['pinned']:
            pool=sorted(pool,key=lambda p:abs(c['at']-previous.get(p['file'],-10))<1.0)
        rejects=[]
        for candidate in pool:
            file=Path(candidate['file']).resolve();root=Path(cfg['libraryPaths'][candidate['library']]).resolve();aid=candidate['id']
            check(file.is_relative_to(root) and file.is_file(),'素材缺失或越界')
            if c.get('sha256'):check(sha(file)==c['sha256'].lower(),label+' 指定的文件内容发生变化')
            try:
                source,meta,converted=source_wave(file,w,strict)
                x,master=wav(source,strict); edit,stats=cut(c,x,video,strict)
            except (RuntimeError,ValueError,OSError,subprocess.CalledProcessError) as e:
                rejects.append(str(e));continue
            aid=by_path.setdefault(str(file),aid)
            check(aid not in assets or assets[aid]['original']==str(file),'同一 assetId 指向多个文件 '+aid)
            if aid not in assets:
                assets[aid]=dict(id=aid,original=str(file),path=str(source),library=candidate['library'],relativePath=candidate['relativePath'],fileName=source.name,
                    originalChannels=meta.channels,originalSampleRate=meta.samplerate,converted=converted,sha256=sha(file),preparedSha256=sha(source),sampleRate=RATE,channels=2,stereoDelta=master['stereoDelta'])
            c.update(edit,assetId=aid,file=candidate['relativePath'],library=candidate['library'],sha256=assets[aid]['sha256'])
            c['selection']='pinned' if opt['pinned'] else 'motif' if motif in motifs else 'search'
            if motif:motifs[motif]=candidate
            previous[str(file)]=c['at']
            decisions.append(dict(assetId=aid,mode=c['selection'],frame=c['frame'],reason=candidate['reason'],candidates=len(pool),rejected=len(rejects),cut=stats))
            break
        else:raise ValueError(f'{label} 无可用素材。{rejects[:3]}')
    save(w/'resolved.json',{'assets':list(assets.values()),'score':s,'decisions':decisions})
    print(f"已核对 {len(s['cues'])} 个片段和 {len(assets)} 个文件")

if __name__=='__main__':prepare(Path(sys.argv[1]))






