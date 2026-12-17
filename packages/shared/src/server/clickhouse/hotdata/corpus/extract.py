import re,glob,json
roots=['../langfuse/packages/shared/src','../langfuse/web/src','../langfuse/worker/src']
tabs=r'\b(traces|observations|scores|events_core|events_full|dataset_run_items_rmt|audit_logs)\b'
out=[];seen=set()
def strip_interp(s):
    res='';i=0
    while i<len(s):
        if s.startswith('${',i):
            d=1;j=i+2
            while j<len(s) and d:
                d+= s[j]=='{'; d-= s[j]=='}'; j+=1
            res+=' 1 ';i=j
        else: res+=s[i];i+=1
    return res
for r in roots:
    for f in glob.glob(r+'/**/*.ts',recursive=True):
        if re.search(r'\.test\.|__tests__|/test',f):continue
        src=open(f).read()
        for m in re.finditer(r'`((?:[^`\\]|\\.|\$\{(?:[^{}]|\{[^{}]*\})*\})*)`',src):
            raw=m.group(1)
            if not re.search(r'\bSELECT\b',raw,re.I) or not re.search(r'\bFROM\s+'+tabs,raw,re.I):continue
            nint=raw.count('${')
            sql=re.sub(r'\s+',' ',strip_interp(raw)).strip()
            if sql in seen:continue
            seen.add(sql)
            out.append({'file':f.replace('../langfuse/',''),'interp':nint,'sql':sql})
json.dump(out,open('corpus.json','w'),indent=1)
print(len(out),sum(1 for o in out if o['interp']==0))
