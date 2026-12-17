"""Inspect the frame clock. Optional offline evidence sheets show changes, not inferred hits."""
import sys, math
from fractions import Fraction
from audio_io import *

def inspect(file):
    data=probe(file); v=next(v for v in data['streams'] if v['codec_type']=='video')
    a=next((a for a in data['streams'] if a['codec_type']=='audio'),{})
    # Decode timestamps so the score cannot accidentally use a different clock (VFR, dropped frames).
    raw=json.loads(cmd([PROBE,'-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time','-of','json',file]))
    t=np.array([float(f['best_effort_timestamp_time']) for f in raw['frames']]); n=len(t)
    rate=v.get('avg_frame_rate','0/0'); rate=rate if rate not in ('0/0','0/1') else v['r_frame_rate']
    fps=float(Fraction(rate)); check(n>0 and fps>0,'帧率或帧数无效')
    check(abs(t[0])<.002 and np.max(np.abs(t-np.arange(n)/fps))<max(.002,.08/fps),'视频时间戳非零起点或非恒定帧率。请先导出零起点恒定帧率副本并重新核帧')
    return dict(frames=n,fps=fps,rate=rate,duration=n/fps,width=v['width'],height=v['height'],codec=v['codec_name'],videoSha256=sha(file),audioChannels=a.get('channels',0),audioSampleRate=int(a.get('sample_rate',0)),audioDuration=float(a.get('duration',0) or 0))

def sheets(video,out,v):
    import cv2
    cap=cv2.VideoCapture(str(video)); check(cap.isOpened(),'视频无法解码')
    dt=[]; prev=None; fps=v['fps']; board=None; B=24; w=246; h=202
    for i in range(v['frames']):
        ok,img=cap.read(); check(ok,'读帧失败 F'+str(i))
        scale=min((w-4)/img.shape[1],(h-24)/img.shape[0]); thumb=cv2.resize(img,None,fx=scale,fy=scale,interpolation=cv2.INTER_AREA)
        gray=cv2.cvtColor(thumb,cv2.COLOR_BGR2GRAY); diff=cv2.absdiff(gray,prev).mean() if prev is not None else 0
        dt.append(dict(frame=i,seconds=round(i/fps,6),change=round(float(diff),2),brightPct=round(float((gray>=230).mean()*100),3)));prev=gray
        j=i%B
        if j==0:board=np.full((4*h,6*w,3),22,np.uint8)
        y=(j//6)*h;x=(j%6)*w+(w-thumb.shape[1])//2
        board[y+21:y+21+thumb.shape[0],x:x+thumb.shape[1]]=thumb
        cv2.putText(board,f'F{i}   {i/fps:.3f}s',((j%6)*w+16,y+16),cv2.FONT_HERSHEY_SIMPLEX,.45,(180,226,242),1,cv2.LINE_AA)
        if j==B-1 or i==v['frames']-1:(out/f'F{i-j:05d}-{i:05d}.jpg').write_bytes(cv2.imencode('.jpg',board,[cv2.IMWRITE_JPEG_QUALITY,90])[1].tobytes())
    cap.release()
    if v['audioChannels']:
        audio=np.frombuffer(cmd([FF,'-nostdin','-v','error','-i',video,'-map','0:a:0','-ac','2','-ar',RATE,'-f','f32le','-']),dtype='<f4').reshape(-1,2)
        for i,row in enumerate(dt):
            z=audio[round(i*RATE/fps):round((i+1)*RATE/fps)]
            row['sourceRmsDb']=round(10*math.log10(max(1e-12,float(np.mean(z*z)))),2) if len(z) else None
    save(out/'frames.json',dt)
    selected=[]
    for m in ('change','brightPct','sourceRmsDb'):
        keep=[]
        for row in sorted((r for r in dt if r.get(m) is not None),key=lambda r:-r[m]):
            if row[m] <= (-80 if m=='sourceRmsDb' else 0):break
            if all(abs(k-row['frame'])>=max(2,round(.14*fps)) for k in keep):
                keep.append(row['frame']);selected.append(dict(metric=m,**row))
            if len(keep)>=max(5,math.ceil(v['duration'])):break
    save(out/'review-candidates.json',sorted(selected,key=lambda x:x['frame']))
    save(out/'timing-score.draft.json',dict(frames=v['frames'],fps=fps,videoSha256=v['videoSha256'],cues=[],markers=[]))

if __name__=='__main__':
    file=Path(sys.argv[1]); out=Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True)
    v=inspect(file);save(out/'video.json',v)
    if '--sheets' in sys.argv:sheets(file,out,v)
    print('画面',v['frames'],'帧',v['rate'],'fps',v['duration'],'秒')
