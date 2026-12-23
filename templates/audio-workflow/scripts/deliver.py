"""Build the portable timeline from a real host export, without editing the host or sources."""
import shutil,sys,uuid
from collections import Counter
from audio_io import *
from reconstruct import reconstruct


def copy_media(root,dest,export,assets,video):
    originals={Path(a['path']).resolve():a for a in assets}; paths={}
    names=Counter(a['fileName'].casefold() for a in assets)
    for i,e in enumerate(export['media']):
        old=e['relativePath']; f=local(root,old); source=Path(e['originalPath']).resolve()
        if e['kind']=='video':
            directory='Video'; digest=video['videoSha256']
        else:
            a=originals[source]; digest=a['preparedSha256']; directory='Audio/Originals'
            if names[source.name.casefold()]>1:directory+=f'/{i:04d}'
        check(sha(f)==digest and sha(source)==digest,'宿主导出发生转码或文件被修改 '+source.name)
        out=dest/directory/source.name
        check(not out.exists() and not re.search(r'["\r\n]',source.name),'文件名冲突或非法 '+source.name)
        out.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(f,out)
        paths[old]=out.relative_to(dest).as_posix()
    return paths


def ordered(labels,values):
    keys=dict.fromkeys(values)
    return list(dict.fromkeys([x for x in labels if x in keys]+list(keys)))


def timeline(work,dest):
    cfg=read(work/'selection.json')['config']; fx=read(work/'fx.json');run=read(work/'run.json');v=read(work/'video.json')
    resolved=read(work/'resolved.json');score=resolved['score'];assets=resolved['assets'];export=read(work/'export.json')
    root=work/'first-export';routes=copy_media(root,dest,export,assets,v)
    head,*blocks=(root/'base.rpp').read_text('utf-8-sig').rstrip().removesuffix('>').split('  <TRACK ')
    refs={t['trackId']:(t,b) for t,b in zip(export['tracks'],blocks,strict=True)}
    name=cfg['name']; labels=cfg.get('actorLabels',{}); groups=cfg.get('groupLabels',{})
    actors=ordered(labels,(c['actor'] for c in score['cues']))
    nick={a:labels.get(a,a) for a in actors}
    for label in nick.values():check(not re.search(r'[<>:"/\\|?*\r\n]',label),'请为角色设置合法的 actorLabels')
    stems={a:f'Stems/{i:02d}_{nick[a]}.wav' for i,a in enumerate(actors,1)}
    for ext in ['.mp4','.wav']:shutil.copyfile(work/'engine'/('preview'+ext),dest/(name+ext))
    series=cfg.get('seriesLabels') or [p['keyword'] for p in cfg['preferredKeywords']]
    rows=[];files={a['id']:a for a in assets}
    for c,p,f,decision in zip(score['cues'],run['placements'],fx['filters'],resolved['decisions'],strict=True):
        pid=p['id'];t=refs[pid][0];a=files[p['assetId']]
        check(pid==f['id'] and c['assetId']==p['assetId']==f['assetId'] and Path(t['assetPath']).resolve()==Path(a['path']).resolve(),'贴片错位 '+pid)
        word=next((s for s in series if s.lower() in a['fileName'].lower()),'')
        row={**c,'id':pid,'gainDb':p['gainDb'],'highpass':f['highpass'],'duck':f['duck'],'series':word,'filename':a['fileName'],
             'raw':routes[t['mediaPath']],'processed':f"Audio/Processed/{pid}/{a['fileName']}",'actorLabel':nick[c['actor']],
             'groupLabel':groups.get(c['group'],c['group']),'decision':decision,'preparedSha256':a['preparedSha256'],
             'converted':a['converted'],'originalChannels':a['originalChannels'],'originalSampleRate':a['originalSampleRate']}
        rows.append(row)
    tracks=[dict(kind='video',name='画面 · 原声静音',ref='video',depth=0)]
    for actor in actors:
        mine=[r for r in rows if r['actor']==actor]
        keys=ordered(groups,(r['group'] for r in mine))
        tracks.append(dict(kind='folder',name=nick[actor],depth=1))
        for j,g in enumerate(keys):
            tracks.append(dict(kind='folder',name=groups.get(g,g),depth=1,child=True))
            parts=[r for r in mine if r['group']==g]
            for k,r in enumerate(parts):
                depth=0 if k+1<len(parts) else -1 if j+1<len(keys) else -2
                r['track']=len(tracks)+1
                label=r['id']+'  '+r['sound']+('  /  '+r['series'] if r['series'] else '')
                tracks.append(dict(kind='placement',name=label,ref=r['id'],depth=depth))
    m=dict(version=1,name=name,tool=fx['package'],policy=fx['policy']['version'],format=fx['format'],video=v,stereoPolicy=cfg['stereoPolicy'],
           master=name+'.wav',preview=name+'.mp4',project=name+'.rpp',rawProject=name+'_原始分轨.rpp',sourceVideo=routes[refs['video'][0]['mediaPath']],
           stems=stems,tracks=tracks,rows=rows,markers=score['markers'],sections=score['sections'],cuts=score['cuts'],mix=run['mixReport'],
           csv='音效点位与素材.csv',score='timing-score.resolved.json',review='声音点位.html' if cfg['generateReviewPage'] else None,
           keywords=cfg['keywords'],notes=cfg.get('notes',''),solo=None)
    save(dest/m['score'],score)
    reconstruct(dest,m)
    write_projects(dest,m,head,refs)
    if 'boss' in stems:
        m['solo']=stems['boss'][:stems['boss'].index('_')+1]+'仅'+nick['boss']+'.mp4'
        cmd([FF,'-nostdin','-v','error','-i',dest/m['preview'],'-i',dest/stems['boss'],'-map','0:v:0','-map','1:a:0','-c:v','copy',
             '-c:a','aac','-b:a','320k','-ar',RATE,'-ac',2,'-movflags','+faststart',dest/m['solo']])
    save(dest/'output-manifest.json',m)
    return m


def color(h):return 16777216+int.from_bytes(bytes.fromhex(h),'little')


def write_projects(dest,m,head,refs):
    fps=m['video']['fps']; rows={r['id']:r for r in m['rows']}
    folder=next(b for t,b in refs.values() if t['kind']=='folder')
    check('  MASTER_VOLUME 1\n' in head and '  SAMPLERATE 48000\n' in head,'请核对宿主模板头')
    head=re.sub(r'^  (?:RENDER_TAILMS|RENDER_TAILFLAG|MASTER_PANLAW)\b.*\n','',head,flags=re.M)
    head=head.replace('  SAMPLERATE 48000\n','  SAMPLERATE 48000 1 0\n').replace('  MASTER_VOLUME 1\n',f"  MASTER_VOLUME {m['reconstruction']['master']:.16f} 0 -1 -1 1\n")
    head+=f'''  RIPPLE 0
  TIMEMODE 5 5 -1 {fps:.12g} 0 0 -1
  ZOOM 82 0 0
  CURSOR 0
  VIDEO_CONFIG 0 0 256
  SMPTESYNC 0 {fps:.12g} 100 40 1000 300 0 0 1 0 0
  MASTER_NCH 2 2
  RENDER_FMT 0 2 48000
  <RENDER_CFG
    {m['format']}
  >
'''
    colors={'G':'BA9BEA','P':'5BC3DF','W':'F0CA63','S':'FF7449','F':'E59953','U':'A799CE'}
    for i,o in enumerate(m['markers'],1):
        tint=color(colors.get(o.get('group'),'62CEC0'))
        head+=f'''  MARKER {i} {o['frame']/fps:.13f} "{o['name']}" 0 {tint} 1 B {{{str(uuid.uuid4()).upper()}}} 0\n'''
    for key,media in [('project','processed'),('rawProject','raw')]:
        blocks=[head]
        for i,t in enumerate(m['tracks'],1):
            depth=t['depth'];width=42
            if t['kind']=='folder':
                b=folder.replace(folder[:38],'{'+str(uuid.uuid4()).upper()+'}')
                if t.get('child'):b=b.replace('BUSCOMP 0 ','BUSCOMP 1 ')
            else:
                ref,b=refs[t['ref']]; b=re.sub(r'^      IID \d+',f'      IID {i}',b,flags=re.M)
                loc=m['sourceVideo'];width=64
                if t['kind']=='placement':
                    r=rows[t['ref']];loc=r[media];width=39
                    b=re.sub(r'^      NAME ".*?"$',lambda _:f'''      NAME "{r['filename']}"''',b,flags=re.M)
                    if media=='processed':b=b.replace('      LOOP 1\n','      LOOP 0\n')
                    b=b.replace('FADEIN 1 ','FADEIN 0 ').replace('FADEOUT 1 ','FADEOUT 0 ')
                    b=b.replace('SNAPOFFS 0',f"SNAPOFFS {r['lead']/1000:.6f}")
                    tint='EAC460' if r['kind']=='warning' else {'boss':'CB7342','player':'5095CC','environment':'429985'}.get(r['actor'],'B582B9')
                    b=re.sub(r'PEAKCOL \d+','PEAKCOL '+str(color(tint)),b)
                b=b.replace('FILE "'+ref['mediaPath']+'"','FILE "'+loc+'"')
            b=re.sub(r'^    NAME ".*?"$',lambda _:f'''    NAME "{t['name']}"''',b,count=1,flags=re.M)
            b=re.sub(r'    ISBUS \d+ -?\d+',f'    ISBUS {1 if depth>0 else 2 if depth<0 else 0} {depth}',b)
            blocks.append('  <TRACK '+b.replace('TRACKHEIGHT 0 ',f'TRACKHEIGHT {width} '))
        (dest/m[key]).write_text(''.join(blocks)+'>\n',encoding='utf8')


if __name__=='__main__':
    work=Path(sys.argv[1]).resolve();dest=work/'delivery';dest.mkdir()
    m=timeline(work,dest)
    from review import write_review
    write_review(dest,m)
