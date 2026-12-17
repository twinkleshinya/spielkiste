"""Offline, self-contained review UI with local media and a BOM CSV for Excel."""
import sys,csv
from audio_io import *

FIELDS={'id':'贴片','track':'轨号','frame':'画面帧','time':'同步秒','delta':'偏移ms','actorLabel':'对象','group':'动作组','kind':'类型','sound':'声音意图','proof':'画面依据','series':'系列','filename':'原文件名','query':'检索词','range':'距离','db':'相对力度dB','gainDb':'贴片增益dB','highpass':'高通Hz','pos':'时间线起点ms','length':'长度ms','src':'源起点ms','lead':'前沿ms','sync':'源同步ms','fade':'淡入ms','tail':'淡出ms','selection':'选材方式','library':'库编号','sha256':'原始SHA256','file':'库内路径','processed':'处理后媒体','raw':'工程原料'}

def cell(x):return "'"+x if isinstance(x,str) and x.lstrip().startswith(('=','+','-','@')) else x

def write_review(dest,m):
    rows=[dict(r,time=(r['pos']+r['lead'])/1000) for r in m['rows']]
    with (dest/m['csv']).open('w',newline='',encoding='utf-8-sig') as fh:
        writer=csv.writer(fh);writer.writerow(FIELDS.values())
        for r in rows:writer.writerow([cell(r[k]) for k in FIELDS])
    v=m['video'];stats=m['reconstruction']
    text=f"""# {m['name']}

[{m['project']}](<{m['project']}>) 为混音工程。高通与避让已经写入保留完整剪辑余量的浮点 WAV，增益、起止位置、淡入淡出和同步点可在 REAPER 调整。

[{m['rawProject']}](<{m['rawProject']}>) 使用处理前的素材和相同剪辑。两份工程都保留静音画面。移动时请保留整个目录。

{v['frames']} 帧 · {v['rate']} fps · {len(rows)} 个声音片段 · {len(m['tracks'])} 轨 · 48 kHz 双声道  
Spielkiste {m['tool']} · reference-v6 {m['policy']} · 主控 {stats['gainDb']} dB · 重建残差 {stats['nullRMS']:.2f} dBFS

{m['notes']}

## 核对画面与素材

- [点位与素材表](音效点位与素材.csv) 使用零基画面帧和从 1 开始的工程轨号。
- [锁定点位](timing-score.resolved.json) 用于复现本次选材。转换素材数为 {len(set(r['raw'] for r in rows if r['converted']))}。
- [技术校验](quality.json) 分别记录媒体检查和原生回渲状态。听感仍需人工复核。
"""
    if m['review']:text+='- [分段试听](声音点位.html) 可选对象、按帧定位和检索源文件。\n'
    (dest/'声音点位与工程说明.md').write_text(text,encoding='utf8')
    if not m['review']:return
    payload={k:m[k] for k in ('name','preview','solo','video','sections','markers')}
    payload['rows']=[{k:r[k] for k in ('id','time','track','frame','sound','proof','series','actor','actorLabel','group','filename','query','pos','length','gainDb')} for r in rows]
    audio,_=wav(dest/m['master'],False)
    payload['peaks']=[round(float(abs(part).max()),5) for part in np.array_split(audio,min(len(audio),640))]
    html=(Path(os.environ.get('SPIELKISTE_WORKFLOW_ROOT') or Path(__file__).resolve().parent.parent)/'templates'/'review.html').read_text('utf-8-sig')
    data=json.dumps(payload,ensure_ascii=False,allow_nan=False).replace('<',r'\u003c').replace('>',r'\u003e').replace('&',r'\u0026')
    (dest/m['review']).write_text(html.replace('@@DATA@@',data),encoding='utf8')

if __name__=='__main__':
    dest=Path(sys.argv[1]);write_review(dest,read(dest/'output-manifest.json'))
