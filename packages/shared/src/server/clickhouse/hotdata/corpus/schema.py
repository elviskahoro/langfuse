import re,glob,json,os
M="../langfuse/packages/shared/clickhouse/migrations/canonical/"
tables={}
def cols_of(body):
    out=[];depth=0;cur=''
    for ch in body:
        if ch=='(':depth+=1
        if ch==')':depth-=1
        if ch==',' and depth==0: out.append(cur);cur=''
        else: cur+=ch
    out.append(cur);return out
for f in sorted(glob.glob(M+"*.up.sql")):
    s=re.sub(r'--[^\n]*','',open(f).read())
    s=re.sub(r'\{[A-Z_]+(:\d+)?\}','',s)
    for m in re.finditer(r'CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)\s*(?:ON CLUSTER\s+\S+)?\s*\((.*?)\)\s*ENGINE',s,re.S|re.I):
        t=m.group(1);d={}
        for c in cols_of(m.group(2)):
            c=c.strip()
            mm=re.match(r'`?(\w+)`?\s+(.+?)(?:\s+(?:DEFAULT|MATERIALIZED|ALIAS|CODEC|COMMENT)\b.*)?$',c,re.S)
            if not mm or re.match(r'(INDEX|PROJECTION|CONSTRAINT)\b',c,re.I):continue
            d[mm.group(1)]=re.sub(r'\s+',' ',mm.group(2)).strip()
        tables[t]=d
    for m in re.finditer(r'ALTER TABLE\s+(\w+)\s+(?:ON CLUSTER\s+\S+\s+)?(.*?)(?:SETTINGS[^;]*)?;',s,re.S|re.I):
        t,rest=m.groups()
        if t not in tables:continue
        for a in re.finditer(r'ADD COLUMN(?: IF NOT EXISTS)?\s+`?(\w+)`?\s+(.+?)(?:\s+(?:DEFAULT|MATERIALIZED|CODEC|COMMENT|AFTER|FIRST)\b.*?)?(?:,\s*ADD|$)',rest,re.S|re.I):
            tables[t][a.group(1)]=re.sub(r'\s+',' ',a.group(2)).strip()
        for a in re.finditer(r'DROP COLUMN(?: IF EXISTS)?\s+`?(\w+)`?',rest,re.I):tables[t].pop(a.group(1),None)
        for a in re.finditer(r'MODIFY COLUMN\s+`?(\w+)`?\s+(.+?)(?:\s+(?:DEFAULT|CODEC)\b.*)?$',rest,re.S|re.I):
            if a.group(1) in tables[t]:tables[t][a.group(1)]=re.sub(r'\s+',' ',a.group(2)).strip()
    for m in re.finditer(r'DROP TABLE(?: IF EXISTS)?\s+(\w+)',s,re.I):tables.pop(m.group(1),None)
json.dump(tables,open('schema.json','w'),indent=1)
for t,d in tables.items():print(t,len(d))
