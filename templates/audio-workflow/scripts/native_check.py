"""REAPER 7 native readback of isolated relative projects plus a null test."""
import sys,shutil,uuid
from audio_io import *

w=Path(sys.argv[1]).resolve(); dest=w/'delivery'; m=read(dest/'output-manifest.json')
config=read(w/'selection.json')['config']
exe=Path(config.get('reaperPath') or os.getenv('REAPER_PATH') or 'C:/Program Files/REAPER (x64)/reaper.exe')
check(exe.is_file(),'找不到 REAPER，请设置 reaperPath 或传 --no-native')
T=w/('native-'+uuid.uuid4().hex[:6]); T.mkdir(); cfg=T/'reaper.ini'
check(']=]' not in str(T),'无法嵌入校验目录')
for d in ('Audio','Video'):shutil.copytree(dest/d,T/d)
(T/'EmptyVST').mkdir()
# Same isolated plugin-index preload as Spielkiste ReaperNative. Never import user preferences.
if os.getenv('APPDATA'):
    index=Path(os.environ['APPDATA'])/'REAPER'/'reaper-vstplugins64.ini'
    if index.is_file():shutil.copyfile(index,T/index.name)
cfg.write_text('[reaper]\nloadlastproj=0\nprojecttabs=0\nsplash=0\nsplash2=0\nlangpack=\nvst_scan=0\nvstpath64='+str(T/'EmptyVST')+'\ndisabledxscan=1\nuserewire=0\nautosaveint=0\n[audioconfig]\nmode=4\n',encoding='utf8')
for key,field in [('mix','project'),('raw','rawProject')]:
    text=local(dest,m[field]).read_text('utf8'); check('  RENDER_STEMS 0' in text and '  RENDER_FILE ' not in text,'工程渲染路径异常')
    (T/(key+'.rpp')).write_text(text.replace('  RENDER_STEMS 0',f'  RENDER_FILE "{(T/key).as_posix()}.wav"\n  RENDER_STEMS 0'),encoding='utf8')
script='''local base=[=[@ROOT@/]=]
local result=assert(io.open(base..'native-report.tsv','w'))
local function line(...)
 local y={...}; for j,x in ipairs(y) do y[j]=tostring(x) end
 result:write(table.concat(y,'\\t'),'\\n');result:flush()
end
local ok,err=xpcall(function()
 line('version',reaper.GetAppVersion())
 for _,key in ipairs({'raw','mix'}) do
  local file=base..key..'.rpp'
  reaper.Main_openProject(file)
  local project,opened=reaper.EnumProjects(-1,'')
  line('open',key,opened)
  assert(opened:lower():gsub('\\\\','/')==file:lower(),'unexpected project')
  local n,m,r=reaper.CountProjectMarkers(project)
  local master=reaper.GetMasterTrack(project)
  local info=function(id) return reaper.GetSetProjectInfo(project,id,0,false) end
  local _,fmt=reaper.GetSetProjectInfo_String(project,'RENDER_FORMAT','',false)
  local fps,drop=reaper.TimeMap_curFrameRate(project)
  line('project',key,reaper.CountTracks(project),reaper.CountMediaItems(project),m,r,reaper.GetProjectLength(project),fps,info('PROJECT_SRATE'),info('RENDER_SRATE'),info('RENDER_CHANNELS'),fmt,reaper.GetMediaTrackInfo_Value(master,'D_VOL'),reaper.GetMediaTrackInfo_Value(master,'I_NCHAN'))
  for j=0,n-1 do
    local _,region,at,ends,name,num,color=reaper.EnumProjectMarkers3(project,j)
    line('marker',key,num,at,name,color)
  end
  for i=0,reaper.CountTracks(project)-1 do
    local track=reaper.GetTrack(project,i); local _,name=reaper.GetTrackName(track)
    line('track',key,i+1,name,reaper.GetMediaTrackInfo_Value(track,'I_NCHAN'),reaper.GetMediaTrackInfo_Value(track,'I_FOLDERDEPTH'),reaper.GetMediaTrackInfo_Value(track,'D_VOL'))
  end
  for i=0,reaper.CountMediaItems(project)-1 do
    local item=reaper.GetMediaItem(project,i);local take=assert(reaper.GetActiveTake(item))
    local src=assert(reaper.GetMediaItemTake_Source(take));local file=reaper.GetMediaSourceFileName(src,'');local dur=reaper.GetMediaSourceLength(src)
    local get=function(id) return reaper.GetMediaItemInfo_Value(item,id) end
    local tk=function(id) return reaper.GetMediaItemTakeInfo_Value(take,id) end
    line('item',key,i+1,reaper.GetMediaSourceNumChannels(src),reaper.GetMediaSourceSampleRate(src),dur,get('D_POSITION'),get('D_LENGTH'),tk('D_STARTOFFS'),get('D_VOL'),tk('D_VOL'),tk('I_CHANMODE'),get('D_FADEINLEN'),get('D_FADEOUTLEN'),get('C_FADEINSHAPE'),get('C_FADEOUTSHAPE'),get('D_SNAPOFFSET'),file)
  end
 end
end,debug.traceback)
if not ok then line('error',err) else line('done',ok) end
result:close()
reaper.defer(function() reaper.Main_OnCommand(40004,0) end)
'''.replace('@ROOT@',T.as_posix())
(T/'verify.lua').write_text(script,encoding='utf8')
args=[str(exe),'-newinst','-nosplash','-noactivate','-ignoreerrors','-cfgfile',str(cfg)]
def invoke(extra):
    kwargs={}
    if os.name=='nt':
        si=subprocess.STARTUPINFO();si.dwFlags|=subprocess.STARTF_USESHOWWINDOW;si.wShowWindow=0
        kwargs['startupinfo']=si
    subprocess.run(args+extra,cwd=str(T),timeout=180,check=True,**kwargs)

invoke([str(T/'verify.lua')]); lines=(T/'native-report.tsv').read_text('utf8').splitlines()
check(lines[-1]=='done\ttrue','REAPER 检查异常 '+str(lines[-3:]))
rows={r['id']:r for r in m['rows']}
for key,media in [('raw','raw'),('mix','processed')]:
    data=[s.split('\t') for s in lines]
    def allof(kind):return [r[2:] for r in data if r[:2]==[kind,key]]
    pr=allof('project')[0];tracks=allof('track');items=allof('item');marks=allof('marker')
    check(list(map(float,pr[:4]))==[len(m['tracks']),len(rows)+1,len(m['markers']),0] and list(map(float,pr[6:9]))==[RATE,RATE,2],'工程计数或采样率错误 '+str(pr))
    check(abs(float(pr[4])-m['video']['duration'])<.0011 and abs(float(pr[5])-m['video']['fps'])<.001 and pr[9]==m['format'] and abs(float(pr[10])-m['reconstruction']['master'])<1e-9 and float(pr[11])==2,'工程属性不匹配 '+str(pr))
    for t,track in zip(tracks,m['tracks'],strict=True):
        check(t[1]==track['name'] and list(map(float,t[2:]))==[2,track['depth'],1],'轨道读取错误 '+str(t))
    for mk,expected in zip(sorted(marks,key=lambda x:int(x[0])),m['markers'],strict=True):
        check(abs(float(mk[1])-expected['frame']/m['video']['fps'])<1e-8 and mk[2]==expected['name'],'标记错误 '+str(mk))
    for item,t in zip(items,(tr for tr in m['tracks'] if tr['kind']!='folder'),strict=True):
        r=rows.get(t['ref']);path=r[media] if r else m['sourceVideo']
        check(Path(item[-1]).resolve()==local(T,path) and sha(T/path)==sha(local(dest,path)),'引用错误 '+path)
        if not r:
            check(float(item[7])==0,'原声未静音');continue
        check(float(item[1])==2 and float(item[2])==RATE and float(item[3])+1/RATE>=float(item[5])+float(item[6]),'媒体信息不正确 '+path)
        expected=[r['pos']/1000,r['length']/1000,r['src']/1000,10**(r['gainDb']/20),1,0,r['fade']/1000,r['tail']/1000,0,0,r['lead']/1000]
        check(np.allclose(list(map(float,item[4:15])),expected,rtol=0,atol=1e-8),'REAPER 贴片参数错误 '+r['id'])
    print(key,'REAPER 读取通过',len(tracks),'轨',len(items),'项',len(marks),'标记',flush=True)
invoke(['-renderproject',str(T/'mix.rpp')])
actual,_=wav(T/'mix.wav',m['stereoPolicy']=='strict'); expected,_=wav(dest/m['master'],m['stereoPolicy']=='strict')
check(actual.shape==expected.shape,'回渲长度不同 '+str((actual.shape,expected.shape)))
err=float(abs(actual-expected).max()*8388608)
check(err<=2,'REAPER 逐样本比对失败 '+str(err))
result=dict(status='passed',version=lines[0].split('\t')[1],opened=['raw','mix'],maxErrorLSB24=err,
            masterSha256=sha(dest/m['master']),projects=[sha(dest/m[f]) for f in ('project','rawProject')])
save(w/'native.json',result);print('REAPER 回渲最大差值',err,'LSB24')

