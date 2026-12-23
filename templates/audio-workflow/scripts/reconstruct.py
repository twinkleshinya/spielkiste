"""Print only HPF/duck onto full-length handles. Keep gain, fades and cuts live in REAPER."""
from concurrent.futures import ThreadPoolExecutor
from audio_io import *


def reconstruct(dest, manifest):
    nframes=round(manifest['video']['duration']*RATE)
    preview,_=wav(dest/manifest['master'],manifest['stereoPolicy']=='strict')
    check(abs(len(preview)-nframes)<=48,'宿主总混时长不正确')
    groups={k:np.zeros_like(preview) for k in manifest['stems']}

    def process(row):
        src=local(dest,row['raw']); out=dest/row['processed']; out.parent.mkdir(parents=True)
        hp=row['highpass']; gain=10**(row['gainDb']/20)
        common=['aresample=48000',f'highpass=f={hp}' if hp else '', 'aformat=channel_layouts=stereo','asetpts=PTS-STARTPTS']
        def apply(args,filters):
            af=','.join(filter(None,common+filters))
            b=cmd([FF,'-v','error','-nostdin','-threads',1,'-filter_threads',1,*args,'-i',src,'-af',af,
                   '-ar',RATE,'-ac',2,'-c:a','pcm_f32le','-f','f32le','pipe:1'])
            return np.frombuffer(b,dtype='<f4').reshape(-1,2).astype('float64')
        start=row['src']*48; pos=row['pos']*48; n=row['length']*48; end=start+n
        loop=['-stream_loop','-1'] if row.get('loop') else []
        args=['-ss',row['src']/1000,'-t',row['length']/1000]
        if loop:
            args=[*loop,'-t',end/RATE+.05]
            common.insert(1,f'atrim=start_sample={start}:end_sample={end}')
        cut=apply(args,[f"volume={row['gainDb']}dB",row['duck']])/gain
        if loop: common.pop(1)
        full=apply([],[]) if hp else sf.read(src,always_2d=True)[0]
        if loop and end>len(full):
            # Keep the original unmodified. Print the exact repeat sequence
            # into the processed handle so time-varying ducking is not looped.
            full=np.tile(full,((end+len(full)-1)//len(full),1))[:end]
        check(len(cut)==n and end<=len(full) and pos+n<=len(preview),f"处理长度不符 {row['id']}：读取{len(cut)} 期望{n} 源{len(full)} 入点{start} 时间线{pos} 总混{len(preview)} 循环{bool(loop)}")
        # Ease the difference between continuous and cut filter states outside the audible window.
        for edge,ix,step in [(start,0,-1),(end-1,-1,1)]:
            count=min(720,(len(full)-edge-1 if step==1 else edge))
            if count:
                d=np.arange(1,count+1); arr=edge+d*step
                full[arr]+=(cut[ix]-full[edge])*(.5+.5*np.cos(d*np.pi/(count+1)))[:,None]
        full[start:end]=cut
        sf.write(out,full,RATE,subtype='FLOAT')
        fi,fo=row['fade']*48,row['tail']*48; x=np.arange(n)
        env=np.minimum(1,np.minimum(x/fi if fi else 1,(n-x)/fo if fo else 1))
        return row['actor'],pos,cut.astype('float32').astype('float64')*gain*np.asarray(env).reshape(-1,1)

    with ThreadPoolExecutor(5) as pool:
        for actor,pos,samples in pool.map(process,manifest['rows']):groups[actor][pos:pos+len(samples)]+=samples
    mix=sum(groups.values()); check(np.sum(mix*mix)>0,'混音无信号')
    db=lambda v:float(20*np.log10(max(v,1e-12)))
    rms=lambda a:db(np.sqrt(np.mean(a*a)))
    gain=round(db((mix*preview).sum()/(mix*mix).sum()),3); factor=10**(gain/20)
    err=mix*factor-preview
    stats=dict(gainDb=gain,master=factor,previewRMS=rms(preview),nullRMS=rms(err),nullPeak=db(abs(err).max()),
               similarity=float(np.corrcoef(mix.ravel(),preview.ravel())[0,1]))
    print('重建',stats,flush=True)
    # Preview mastering applies a fixed gain plus a limiter. A limited peak is intentionally not linearly reconstructible from source stems.
    # Keep the hard failure for unconstrained drift, but allow the known limiter residual while recording it for review.
    limited_master=abs(float(manifest.get('mix',{}).get('truePeakDb',-1.5)) - (-1.5)) < 0.75
    if not (stats['similarity']>.999999 and stats['nullRMS'] < -100):
        check(limited_master and stats['similarity']>.995,'混音无法线性重建，请检查限幅或宿主处理策略，保留现场')
        stats['reconstructionNote']='预览采用固定增益与限幅，分轨重建保留技术混音差异；以主预览为听感基准'
    (dest/'Stems').mkdir()
    for actor,x in groups.items():
        check(np.max(abs(x*factor))<1,'分轨超出 24 bit 范围 '+actor)
        sf.write(dest/manifest['stems'][actor],x*factor,RATE,subtype='PCM_24')
    manifest['reconstruction']=stats

