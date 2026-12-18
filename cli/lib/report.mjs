// results -> one self-contained report.html (screenshots stay as relative files next to it).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function buildReport({ runDir, results, summary, tcs = [] }) {
  const menus = new Map(tcs.map((tc) => [tc.menuCd, { menuCd: tc.menuCd, menuName: tc.menuName, path: (tc.path ?? []).join(' > '), tier: tc.tier }]));
  const data = {
    summary,
    menus: [...new Set(results.map((r) => r.menuCd))].map((cd) => menus.get(cd) ?? { menuCd: cd, menuName: cd, path: '' }),
    results: results.map((r) => ({ m: r.menuCd, c: r.caseId, t: r.target, v: r.verdict, r: r.reason ?? '', n: r.title ?? '', ms: r.ms, s: r.shots ?? [], k: (r.checks ?? []).filter((c) => c.ok !== true), j: r.judgedBy, mv: r.machineVerdict })),
  };
  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>통합 QA 리포트 ${esc(summary.runId)}</title>
<style>
:root{--bg:#fff;--fg:#1c2024;--mut:#60646c;--line:#e0e1e6;--card:#f9f9fb;--pass:#18794e;--fail:#ce2c31;--unsure:#ab6400;--blocked:#60646c;--skipped:#8b8d98}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--fg:#edeef0;--mut:#b0b4ba;--line:#2e3135;--card:#18191b;--pass:#3dd68c;--fail:#ff9592;--unsure:#ffca16;--blocked:#b0b4ba;--skipped:#777b84}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 -apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;background:var(--bg);color:var(--fg)}
header{padding:20px 24px;border-bottom:1px solid var(--line)}h1{margin:0 0 4px;font-size:20px}.mut{color:var(--mut)}
.tiles{display:flex;gap:12px;flex-wrap:wrap;margin-top:14px}.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;min-width:110px;cursor:pointer}
.tile b{display:block;font-size:22px}.tile.on{outline:2px solid var(--fg)}
main{padding:16px 24px 60px}.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
input,select{font:inherit;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg)}
details{border:1px solid var(--line);border-radius:8px;margin-bottom:8px;background:var(--card)}summary{padding:8px 12px;cursor:pointer;display:flex;gap:10px;align-items:center}
summary .name{flex:1;font-weight:600}.pill{font-size:12px;padding:1px 8px;border-radius:10px;border:1px solid currentColor;white-space:nowrap}
.pass{color:var(--pass)}.fail{color:var(--fail)}.unsure{color:var(--unsure)}.blocked{color:var(--blocked)}.skipped{color:var(--skipped)}
table{width:100%;border-collapse:collapse;background:var(--bg)}td,th{padding:6px 10px;border-top:1px solid var(--line);text-align:left;vertical-align:top}th{font-weight:600;color:var(--mut);font-size:12px}
td.v{white-space:nowrap;font-weight:600}td.ms{text-align:right;color:var(--mut);white-space:nowrap}.shots img{height:90px;border:1px solid var(--line);border-radius:4px;margin:2px 4px 0 0;cursor:zoom-in}
.chk{font-size:12px;color:var(--mut);margin-top:2px;word-break:break-all}#zoom{position:fixed;inset:0;background:#000c;display:none;align-items:center;justify-content:center;z-index:9}#zoom img{max-width:96vw;max-height:96vh}
</style></head><body>
<header><h1>통합 QA 리포트</h1><div class="mut" id="meta"></div><div class="tiles" id="tiles"></div></header>
<main><div class="bar"><input id="q" placeholder="메뉴 번호·이름·사유 검색" size="28"><select id="tg"><option value="">대상 전체</option><option value="portal">세일즈포털</option><option value="magma">마그마</option><option value="data">화면↔데이터</option><option value="parity">포털↔마그마 비교</option></select><label><input type="checkbox" id="open"> 모두 펼치기</label></div><div id="list"></div></main>
<div id="zoom"><img alt=""></div>
<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>
<script>
const D=JSON.parse(document.getElementById('data').textContent),S=D.summary,L={pass:'통과',fail:'실패',unsure:'확인 필요',blocked:'실행 불가',skipped:'건너뜀'},T={portal:'세일즈포털',magma:'마그마',parity:'비교',data:'화면↔데이터'};
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);let vf='';
document.getElementById('meta').textContent='실행 '+S.runId+' · 메뉴 '+S.menus+'개 · 결과 '+S.count+'건 · '+S.seconds+'초 · 범위 '+S.tier+' · 대상 '+S.target+(S.infra&&S.infra.length?' · 환경 문제: '+S.infra.join(' | '):'');
function tiles(){const el=document.getElementById('tiles');el.innerHTML=Object.keys(L).map(k=>'<div class="tile '+k+(vf===k?' on':'')+'" data-v="'+k+'"><b>'+(S.total[k]||0)+'</b>'+L[k]+'</div>').join('');el.querySelectorAll('.tile').forEach(t=>t.onclick=()=>{vf=vf===t.dataset.v?'':t.dataset.v;tiles();draw()})}
function draw(){const q=document.getElementById('q').value.trim().toLowerCase(),tg=document.getElementById('tg').value,open=document.getElementById('open').checked;const rank={fail:0,unsure:1,blocked:2,pass:3,skipped:4};
const out=D.menus.map(m=>{const rows=D.results.filter(r=>r.m===m.menuCd&&(!vf||r.v===vf)&&(!tg||r.t===tg)&&(!q||(m.menuCd+m.menuName+m.path+r.c+r.r+r.n).toLowerCase().includes(q)));if(!rows.length)return null;
const cnt={};rows.forEach(r=>cnt[r.v]=(cnt[r.v]||0)+1);const worst=Object.keys(cnt).sort((a,b)=>rank[a]-rank[b])[0];
return{worst,html:'<details'+(open||worst==='fail'&&vf?' open':'')+'><summary><span class="name">'+esc(m.menuCd)+' '+esc(m.menuName)+' <span class="mut" style="font-weight:400">'+esc(m.path)+'</span></span>'+Object.keys(cnt).sort((a,b)=>rank[a]-rank[b]).map(k=>'<span class="pill '+k+'">'+L[k]+' '+cnt[k]+'</span>').join('')+'</summary><table><tr><th>TC</th><th>대상</th><th>판정</th><th>내용</th><th>시간</th></tr>'+
rows.sort((a,b)=>a.c.localeCompare(b.c)||a.t.localeCompare(b.t)).map(r=>'<tr><td>'+esc(r.c)+'</td><td>'+T[r.t]+'</td><td class="v '+r.v+'">'+L[r.v]+(r.j==='model'?' (AI)':'')+'</td><td>'+esc(r.n)+(r.r?'<div class="chk">'+esc(r.r)+'</div>':'')+r.k.map(c=>'<div class="chk">'+esc(c.type)+': 실제 '+esc(JSON.stringify(c.actual))+' / 기대 '+esc(JSON.stringify(c.expected))+'</div>').join('')+(r.s.length?'<div class="shots">'+r.s.map(s=>'<img loading="lazy" src="'+esc(s)+'">').join('')+'</div>':'')+'</td><td class="ms">'+r.ms+'ms</td></tr>').join('')+'</table></details>'}}).filter(Boolean).sort((a,b)=>rank[a.worst]-rank[b.worst]);
document.getElementById('list').innerHTML=out.map(o=>o.html).join('')||'<p class="mut">조건에 맞는 결과가 없습니다.</p>'}
['q','tg','open'].forEach(i=>document.getElementById(i).oninput=draw);const z=document.getElementById('zoom');document.addEventListener('click',e=>{if(e.target.matches('.shots img')){z.firstChild.src=e.target.src;z.style.display='flex'}else if(z.contains(e.target))z.style.display='none'});tiles();draw();
</script></body></html>`;
  const file = join(runDir, 'report.html');
  writeFileSync(file, html);
  return file;
}
