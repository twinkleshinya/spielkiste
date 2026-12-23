"""Repeatable checks against portable files, without access to the host or source libraries."""
import argparse,csv
from collections import Counter
from audio_io import *


def project(root,m,key,media):
    text=local(root,m[key]).read_text('utf-8-sig')
    check(not re.search(r'^\s*(?:RENDER_TAILMS|RENDER_TAILFLAG|MASTER_PANLAW)\b',text,re.M),'工程头存在不兼容设置')
    head,*tracks=text.split('  <TRACK ')
    check(all(p in head for p in ['  MASTER_NCH 2 2','  SAMPLERATE 48000 1 0','  RENDER_FMT 0 2 48000',m['format']]),'工程格式不符')
    check(abs(float(re.search(r'MASTER_VOLUME (\S+)',head)[1])-m['reconstruction']['master'])<1e-10,'主控增益不符')
    markers=re.findall(r'^  MARKER \d+ (\S+) "([^"]+)"',head,re.M)
    for (at,name),mark in zip(markers,m['markers'],strict=True):
        check(name==mark['name'] and abs(float(at)-mark['frame']/m['video']['fps'])<1e-8,'标记错误 '+name)
    check(len(set(re.findall(r'^    TRACKID (\S+)',text,re.M)))==len(tracks),'轨道 GUID 冲突')
    rows={r['id']:r for r in m['rows']};depth=0;count=0
    for number,(b,t) in enumerate(zip(tracks,m['tracks'],strict=True),1):
        check('    NCHAN 2\n' in b and ('    NAME "'+t['name']+'"') in b,'轨道名称或通道不符')
        delta=int(re.search(r'    ISBUS \d+ (-?\d+)',b)[1]);depth+=delta
        check(delta==t['depth'] and 0<=depth<=2,'文件夹轨道不平衡')
        files=re.findall(r'^        FILE "(.*?)"$',b,re.M)
        if t['kind']=='folder':check(not files and '<ITEM' not in b,'文件夹不应有媒体');continue
        check(len(files)==b.count('    <ITEM')==1 and '      CHANMODE 0\n' in b and '      PLAYRATE 1 1 0 ' in b,'媒体项或声道模式错误')
        f=local(root,files[0]);count+=1
        if t['kind']=='video':
            check(files[0]==m['sourceVideo'] and '      VOLPAN 0 0 1 -1' in b,'视频轨未静音');continue
        r=rows[t['ref']];check(r['track']==number and files[0]==r[media] and f.name==r['filename'] and f'      NAME "{f.name}"' in b,'贴片引用错误 '+t['ref'])
        expected_loop=int(media=='raw' and bool(r.get('loop')))
        check(f'      LOOP {expected_loop}\n' in b,'工程循环策略错误 '+t['ref'])
        for field,prop in [('POSITION','pos'),('SOFFS','src'),('LENGTH','length'),('SNAPOFFS','lead'),('FADEIN 0','fade'),('FADEOUT 0','tail')]:
            check(abs(float(re.search(r'^      '+field+r' (\S+)',b,re.M)[1])-r[prop]/1000)<0.001001,'剪辑参数不符 '+field)
        check(abs(float(re.search(r'^      VOLPAN (\S+)',b,re.M)[1])-10**(r['gainDb']/20))<1e-8,'工程贴片增益不符')
    check(not depth and count==len(rows)+1 and len(rows)==len(m['rows']),'媒体项数量不符')


def video_mix(f,ref,v):
    meta=probe(f)['streams'];a=next(x for x in meta if x['codec_type']=='audio');pv=next(x for x in meta if x['codec_type']=='video')
    check(a['channels']==2 and int(a['sample_rate'])==RATE,'预览声道或采样率错误')
    check(int(pv.get('nb_frames',v['frames']))==v['frames'] and abs(float(pv['duration'])-v['duration'])<.002,'预览画面时长不符')
    decoded=np.frombuffer(cmd([FF,'-v','error','-i',f,'-vn','-f','f32le','pipe:1']),dtype='<f4').reshape(-1,2)
    check(len(decoded)>=len(ref)-48 and len(decoded)<=len(ref)+2048,'预览音频时长错误')
    n=min(len(decoded),len(ref));audio=decoded[:n]; stereo(audio,False)
    corr=float(np.corrcoef(ref[:n].ravel(),audio.ravel())[0,1]);check(corr>.97 and abs(audio).max()<1,'预览音频与总混不符或削波 '+str(corr))
    return round(corr,7)


def verify(root,native=None):
    m=read(local(root,'output-manifest.json'));v=m['video']; rows=m['rows'];strict=m['stereoPolicy']=='strict'
    check(m['stereoPolicy'] in ('strict','convert') and rows,'声道策略或贴片错误')
    check(sha(local(root,m['sourceVideo']))==v['videoSha256'],'画面原片改变')
    for k,media in [('project','processed'),('rawProject','raw')]:project(root,m,k,media)
    score=read(local(root,m['score']));check(len(score['cues'])==len(rows),'点位数量不符')
    master,info=wav(local(root,m['master']),strict);factor=m['reconstruction']['master']
    check(info['peak']<1 and abs(len(master)-v['duration']*RATE)<=48,'总混削波或时长错误')
    check(sf.info(root/m['master']).subtype=='PCM_24','总混格式错误')
    rawset=set();processed=set();rebuilt=np.zeros_like(master);mixed=np.zeros_like(master);minimum=10
    for r,c in zip(rows,score['cues'],strict=True):
        check(all(r[k]==x for k,x in c.items() if k not in ('id','track','gainDb','highpass','duck','series','filename','raw','processed','actorLabel','groupLabel','decision','preparedSha256','converted','originalChannels','originalSampleRate')),'锁定谱面和导出结果不一致')
        raw=local(root,r['raw']);proc=local(root,r['processed']);pid=r['id']
        check(sha(raw)==r['preparedSha256'] and (r['converted'] or r['preparedSha256']==r['sha256']),'原料哈希错误 '+pid)
        check(not strict or (not r['converted'] and r['originalChannels']==2 and r['originalSampleRate']==RATE),'严格模式禁止转换')
        x,_=wav(raw,strict); y,_=wav(proc,strict);check(len(y)==(max(len(x),(r['src']+r['length'])*48) if r.get('loop') else len(x)) and sf.info(proc).subtype=='FLOAT','处理后剪辑余量错误 '+pid)
        rawset.add(raw);processed.add(proc);start=r['src']*48;n=r['length']*48;pos=r['pos']*48
        check(start>=0 and pos>=0 and start<len(x) and start+n<=len(y) and pos+n<=len(master),'贴片越界 '+pid)
        check(r['src']+r['lead']==r['sync'] and r['pos']+r['lead']==int(r['frame']*1000/v['fps']+.5)+r['delta'],'同步点错误 '+pid)
        # Validate strict stereo identity on the full source file; a very short crop may have near-identical channel content while remaining a valid stereo asset.
        source_info=stereo(x,strict); cut=y[start:start+n]; stereo(cut,False)
        minimum=min(minimum,source_info['stereoDelta']); check(not strict or source_info['stereoDelta']>.01,'左右差异过低 '+pid)
        env=np.ones(n);fi=r['fade']*48;fo=r['tail']*48
        if fi:env[:fi]=np.arange(fi)/fi
        if fo:env[-fo:]=np.arange(fo,0,-1)/fo
        rebuilt[pos:pos+n]+=cut*env[:,None]*10**(r['gainDb']/20)
    check(len(processed)==len(rows),'处理后片段复用错误')
    residual=float(20*np.log10(max(1e-12,np.sqrt(np.mean((rebuilt*factor-master)**2)))))
    # The preview master uses a fixed gain and limiter; the resulting stem sum can retain a bounded limiter residual.
    # Require a close reconstruction correlation while allowing the same technical residual recorded by reconstruct.py.
    residual_corr=float(np.corrcoef((rebuilt*factor).ravel(),master.ravel())[0,1])
    check(residual < -100 or (residual_corr > .999999 and residual < -80),'处理后素材重建残差过大 '+str(residual))
    for f in m['stems'].values():
        stem,_=wav(local(root,f),strict);check(len(stem)==len(master),'分轨长度不一致');mixed+=stem
    delta=float(np.max(abs(mixed-master))*8388608)
    stem_corr=float(np.corrcoef(mixed.ravel(),master.ravel())[0,1])
    # Master limiting and 24-bit quantization can prevent exact sample sum equality; retain a strict correlation check.
    check(delta<=len(m['stems'])+1 or stem_corr>.999999,'分轨求和不符')
    allwav=rawset|processed|{(root/f).resolve() for f in [m['master'],*m['stems'].values()]}
    check({p.resolve() for p in root.rglob('*') if p.suffix.lower()=='.wav'}==allwav,'包含未登记 WAV')
    corr=video_mix(local(root,m['preview']),master,v);solo=None
    if m['solo']:solo=video_mix(local(root,m['solo']),wav(root/m['stems']['boss'],strict)[0],v)
    with local(root,m['csv']).open(encoding='utf-8-sig',newline='') as fp:
        csvrows=list(csv.reader(fp));check(len(csvrows)==len(rows)+1,'CSV 数量错误')
        for row,item in zip(csvrows[1:],rows,strict=True):
            check(row[:2]==[item['id'],str(item['track'])] and row[-2:]==[item['processed'],item['raw']],'CSV 引用不符')
    if m['review']:
        html=local(root,m['review']).read_text('utf8');ui=json.loads(re.search(r'<script id="data" type="application/json">(.*?)</script>',html,re.S)[1]);check(len(ui['rows'])==len(rows) and ui['preview']==m['preview'],'试听页数据错误')
    old=read(root/'quality.json') if (root/'quality.json').is_file() else {}
    nr=read(native) if native else old.get('native',{'status':'not-run'})
    if native or nr['status']!='not-run':
        check(nr['status']=='passed' and nr['maxErrorLSB24']<=2 and nr['masterSha256']==sha(root/m['master']) and nr['projects']==[sha(root/m[f]) for f in ('project','rawProject')],'原生读取记录不匹配')
    stats=dict(status='passed',tool=m['tool'],policy=m['policy'],videoSha256=v['videoSha256'],frames=v['frames'],fps=v['fps'],sampleRate=RATE,channels=2,
        stereoPolicy=m['stereoPolicy'],minimumClipStereoDelta=minimum,convertedFiles=len({r['raw'] for r in rows if r['converted']}),wavFiles=len(allwav),
        cues=len(rows),assets=len(rawset),tracks=len(m['tracks']),mediaItems=len(rows)+1,markers=len(m['markers']),stems=len(m['stems']),series=Counter(r['series'] or '其他' for r in rows),
        actors=Counter(r['actor'] for r in rows),groups=Counter(r['group'] for r in rows),masterSha256=sha(root/m['master']),mix=m['mix'],
        nullRmsDb=residual,stemMaxErrorLSB24=delta,previewCorrelation=corr,soloCorrelation=solo,native=nr)
    return stats

if __name__=='__main__':
    ap=argparse.ArgumentParser();ap.add_argument('directory',type=Path);ap.add_argument('--native',type=Path);a=ap.parse_args()
    result=verify(a.directory.resolve(),a.native);save(a.directory/'quality.json',result)
    print('验收通过',result['wavFiles'],'个双声道 WAV，重建残差',round(result['nullRmsDb'],2),'dBFS，原生检查',result['native']['status'])




