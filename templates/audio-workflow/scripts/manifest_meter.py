"""Local meters for the model manifest. No source edits or semantic filtering."""
import os
import hashlib
from pathlib import Path
from audio_io import RATE, read, save, check, sf, np, stereo


def features(file, strict):
    with sf.SoundFile(file) as audio:
        rate, channels = audio.samplerate, audio.channels
        if strict:
            check(file.suffix.lower()=='.wav' and rate==RATE and channels==2 and audio.format in ('WAV','WAVEX','RF64'), '非原生 48 kHz 双声道 WAV')
        duration = len(audio)/rate
        # Bound working memory even for long ambience/music. The complete
        # selected file and actual edit are checked again by the delivery worker.
        data = audio.read(min(len(audio), 12*rate), always_2d=True, dtype='float32')
    check(len(data)>=rate*.01 and np.isfinite(data).all(), '无法读取有效声音')
    if strict:
        check(stereo(data)['stereoDelta']>.01, '左右声道没有足够差异')
    peak = np.max(np.abs(data))
    check(peak>.0003, '片段无有效信号')
    block = max(1,round(rate*.005))
    x = data[:len(data)//block*block]
    power = np.mean(x.reshape(len(x)//block,-1)**2, axis=1, dtype=np.float64)
    env = np.sqrt(power/np.max(power))
    onset = int(np.argmax(env>.025))
    end = len(env)-int(np.argmax(env[::-1]>.025))
    window = min(len(power),round(.09*rate/block))
    rms = np.max(np.convolve(power,np.ones(window)/window,'valid'))
    # Average the spectra of both channels; a mono fold-down can hide phase-opposed material.
    n=min(2048,len(data))
    chunks=data[:len(data)//n*n].reshape(-1,n,channels)[::max(1,len(data)//n//80)]
    spec=np.mean(np.abs(np.fft.rfft(chunks*np.hanning(n)[None,:,None],axis=1))**2,axis=(0,2))
    spec/=max(spec.sum(),1e-15)
    hz=np.fft.rfftfreq(n,1/rate)
    bands=np.histogram(hz,[0,80,160,315,630,1250,2500,5000,10000,np.inf],weights=spec)[0]
    t=lambda i:round(i*block/rate,4)
    db=lambda p:round(float(10*np.log10(max(1e-12,p))),2)
    return dict(duration=duration,channels=channels,sampleRate=rate,onset=t(onset),peakDb=db(peak**2),rmsDb=db(np.mean(power)),
        acoustics=dict(version=1,fingerprint=hashlib.sha256(data.tobytes()).hexdigest(),sampledStart=0,sampledDuration=t(len(env)),
            attackTime=t(int(np.argmax(env>=.55))),rms90Db=db(rms),energyEnd=t(end),activeDuration=t(int(np.sum(env>.025))),
            centroid=round(float(hz@spec)),bands=bands.round(5).tolist(),envelope=[round(float(np.max(v)),3) for v in np.array_split(env,min(16,len(env)))],label='本机双通道测量' if channels==2 else '本机声学测量'))


def manifest(work):
    job=read(work/'manifest.json')
    roots=[Path(root).resolve(strict=True) for root in job['roots']]
    strict=job['strict']
    cache=work.parent.parent.parent/'candidate-meter-cache'
    cache.mkdir(exist_ok=True)
    results={}
    for item in job['items']:
        try:
            file=Path(item['file']).resolve(strict=True)
            check(any(file.is_relative_to(root) for root in roots),'素材越界')
            stat=file.stat()
            key=hashlib.sha256(str((1,str(file),stat.st_size,stat.st_mtime_ns,strict)).encode()).hexdigest()
            entry=cache/(key+'.json')
            try:
                result=read(entry)
                if result.get('acoustics',{}).get('version')!=1: raise ValueError('cache')
                results[item['id']]={'cached':True,'value':result}
                continue
            except (OSError,ValueError,AttributeError): pass
            result=features(file,strict)
            temp=entry.with_suffix('.'+str(os.getpid())+'.tmp')
            save(temp,result)
            temp.replace(entry)
            results[item['id']]={'value':result}
        except (OSError,ValueError,RuntimeError) as err:
            results[item['id']]={'error':str(err)[:180]}
    save(work/'manifest-results.json',results)
